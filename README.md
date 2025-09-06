## Relayer Service – PIONE Bridge

The Relayer system acts as the "eyes and ears" of the Bridge: it listens to on-chain events from multiple Bridge deployments (source/target), stores data in MongoDB via Prisma, and provides endpoints for validators to check and approve actions (mint/release).

### 1. Architecture Overview

Main flow:

1. Configure the list of Bridge deployments via environment variables (address, chainId, source/target, startBlock).
2. On startup: backfill history (if `startBlock` is set), then attach live listeners.
3. Every log goes through the pipeline: dedupe (ProcessedLog) → parse → save to the corresponding event model → update/create `Action` (if relevant) → link back to origin (depositId or burnId).
4. Watchdog periodically updates `lastBlock` for monitoring purposes.

### 2. Tracked Events

| Event                | Meaning                                | Prisma Model                        |
| -------------------- | -------------------------------------- | ----------------------------------- |
| Locked               | Lock token on source                   | LockedEvent                         |
| BurnInitiated        | Burn wrapped token on target           | BurnInitiatedEvent                  |
| MintExecuted         | Mint wrapped token (after MINT Action) | MintExecutedEvent                   |
| ReleaseExecuted      | Release original token (after RELEASE) | ReleaseExecutedEvent                |
| ActionProposed       | Propose action (MINT/RELEASE)          | ActionProposedEvent + Action        |
| ActionApproved       | Signer approval                        | ActionApprovedEvent                 |
| ActionExecuted       | Action completed                       | ActionExecutedEvent + update Action |
| TimelockUpdated      | Change timelock duration               | TimelockUpdatedEvent                |
| EmergencyPause       | Pause / Unpause                        | EmergencyPauseEvent                 |
| WrappedTokenDeployed | Deploy bridge representation token     | WrappedTokenDeployedEvent           |
| SignersUpdated       | Update signers + threshold             | SignersUpdatedEvent                 |

### 3. Main Tables & Links

| Model                            | Purpose                                                           |
| -------------------------------- | ----------------------------------------------------------------- |
| Action                           | Unified state (approvals, executed, originId, chain ids)          |
| LockedEvent / BurnInitiatedEvent | Origin for Action (depositId / burnId)                            |
| ProcessedLog                     | Dedupe by txHash:logIndex (avoid double-processing backfill/live) |
| BridgeDeployment                 | Track each deployment (isSourceChain, lastBlock)                  |

`expectedActionId`: Relayer precomputes actionId using the on-chain formula `keccak256("ACTION", type, originId)` (same as `BridgeIdLib.actionId`). Used to link when ActionProposed arrives after origin or vice versa.

### 4. Linking Action ↔ Origin

1. On Locked: create/update `LockedEvent` + compute `expectedActionId` (type=0) → if Action exists, link `originId` and source/targetChainId.
2. On BurnInitiated: similar (type=1).
3. On ActionProposed: create `Action` → lookup `LockedEvent`/`BurnInitiatedEvent` with `expectedActionId` = actionId to link if not already linked.

### 5. Backfill

- Split into chunks (default 1500 blocks) → scan each event topic → parse → save.
- Progress recorded in `BridgeDeployment.lastBlock` for resume.
- Use `ProcessedLog` to avoid double insert if overlapping.

### 6. Dedupe & Reliability

- Each log has a composite id `txHash:logIndex` → save to ProcessedLog before processing.
- Live listener and backfill both use `handleParsedEvent`.
- Retry/getLogsWithRetry (simple exponential) for RPC log fetch.
- Watchdog (default 30s) updates latest lastBlock – helps dashboard health.

### 7. Key Environment Variables

| Variable                     | Description                      | Example                 |
| ---------------------------- | -------------------------------- | ----------------------- |
| DATABASE_URL                 | MongoDB URI                      | mongodb://...           |
| BRIDGE_ADDRESSES             | List of Bridge addresses (comma) | 0xabc,0xdef             |
| BRIDGE_CHAIN_IDS             | List of corresponding chainIds   | 11155111,84532          |
| BRIDGE_IS_SOURCE             | 1 if source, 0 if target         | 1,0                     |
| BRIDGE_START_BLOCKS          | Backfill start block (optional)  | 1234567,890123          |
| RPC_URLS                     | RPC for each chain               | https://..1,https://..2 |
| BACKFILL_BLOCK_CHUNK         | Backfill chunk size              | 1500                    |
| RELAYER_WATCHDOG_INTERVAL_MS | Watchdog interval                | 30000                   |

### 8. REST Endpoints

Prefix: `/relayer`

| Endpoint                               | Purpose                                          |
| -------------------------------------- | ------------------------------------------------ |
| GET /pending-actions?limit=50          | List of actions not yet executed                 |
| GET /pending-actions/paged?skip=&take= | Paginated pending actions                        |
| GET /actions/:id                       | Raw Action info                                  |
| GET /actions/:id/full                  | Action + origin + approvals + execution + status |
| GET /actions/:id/approvals             | List of approvals by time                        |
| GET /deposits/:id                      | LockedEvent by depositId                         |
| GET /burns/:id                         | BurnInitiatedEvent by burnId                     |
| GET /signers/latest                    | Latest signers & threshold                       |
| GET /stats                             | Pending/executed stats + signer set              |
| GET /health                            | List of BridgeDeployment + lastBlock             |

`status` in `/actions/:id/full`:

- PENDING: not enough approvals or timelock not passed.
- READY: enough approvals (off-chain check, not yet executed).
- EXECUTED: ActionExecuted event received.

### 9. Validator Proposal & Verification Flow

1. Relayer receives `Locked` (source) or `BurnInitiated` (target) → creates origin.
2. Signer calls on-chain `proposeMint` or `proposeRelease` → ActionProposed.
3. Relayer updates Action, links origin, shows in `/pending-actions`.
4. Signers fetch details at `/actions/:id/full`, check origin data (amount, token, chainId) and current approvals.
5. Call on-chain `approveAction` → `ActionApproved` event → Relayer updates.
6. When enough approvals + timelock, signer calls `executeAction` → `ActionExecuted` → status updated.

### 10. Local Run

```bash
pnpm install
pnpm prisma generate # if schema changed
pnpm run start:dev
```

Set up `.env` accordingly (at least: `DATABASE_URL`, all BRIDGE\_\* and RPC_URLS).

### 11. Future Extensions

- Circuit breaker for repeated RPC errors.
- Metrics / Prometheus exporter (latency from block timestamp → now).
- WebSocket RPC fallback to HTTP on disconnect.
- Add filter query (by token, by chain) for actions.

### 12. Maintenance

- When adding new events: update ABI in `relayer.service.ts`, add Prisma model if needed, regenerate client.
- With `ProcessedLog`, backfill re-run is safe (idempotent).

### 13. OpenAPI (Swagger) Documentation

The Relayer service can expose OpenAPI (Swagger) documentation for all REST endpoints, making it easy to explore and test the API from your browser.

**How to enable:**

1. Ensure the NestJS Swagger module is installed:
   ```bash
   pnpm add @nestjs/swagger swagger-ui-express
   ```
2. In your main bootstrap file (usually `main.ts`), add the following:

   ```typescript
   import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';

   // ...existing code...

   const config = new DocumentBuilder()
     .setTitle('Relayer API')
     .setDescription('PIONE Bridge Relayer REST API')
     .setVersion('1.0')
     .build();
   const document = SwaggerModule.createDocument(app, config);
   SwaggerModule.setup('api', app, document);
   ```

3. Start the Relayer service as usual:
   ```bash
   pnpm run start:dev
   ```
4. Open your browser and visit: [http://localhost:3000/api](http://localhost:3000/api)

You will see the interactive OpenAPI (Swagger UI) documentation for all endpoints under `/relayer`.

### 14. Related Projects

This Relayer service is part of the Axiom Bridge ecosystem. For a complete understanding of the system, check out these related repositories:

- **[Axiom Protocol](https://github.com/Axyl1410/axiom-protocol)** - Core protocol implementation and smart contracts
- **[Axiom Bridge Contract](https://github.com/Axyl1410/axiom-bridge-contract)** - Bridge smart contracts for cross-chain operations
- **[Axiom Validator](https://github.com/Axyl1410/axiom-validator)** - Validator node implementation for bridge security

---

Relayer only reads data; does not sign transactions. Validators should verify origin values (amount/token/chain) before approving. Consider cross-checking with multiple RPC providers to avoid fake data.

---

Relayer Service is ready to help validators monitor and coordinate Cross-chain Bridge operations transparently.
