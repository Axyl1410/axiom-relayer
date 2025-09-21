# Bridge Relayer & Proposer Refactor Guide

## Tổng quan

Dự án đã được refactor để tách nhỏ `RelayerService` và `ProposerService` thành các thành phần dễ bảo trì hơn mà không thay đổi logic cốt lõi.

## Cấu trúc mới

### 1. Common Services (`src/common/services/`)

#### ConnectionManagerService
- **Chức năng**: Quản lý kết nối blockchain và providers
- **Tách từ**: Logic provider management trong RelayerService
- **Lợi ích**: Tái sử dụng được cho cả Relayer và Proposer

#### EventStorageService
- **Chức năng**: Xử lý việc lưu trữ events vào database
- **Tách từ**: Các method `store*Event` trong RelayerService
- **Lợi ích**: Tách biệt logic database, dễ test

#### EventScannerService
- **Chức năng**: Quét và parse events từ blockchain
- **Tách từ**: Logic scanning trong RelayerService
- **Lợi ích**: Có thể tái sử dụng cho các module khác

#### EventProcessorService
- **Chức năng**: Xử lý và route events đã parse
- **Tách từ**: Logic xử lý events trong RelayerService
- **Lợi ích**: Tách biệt logic xử lý, dễ mở rộng

#### ActionLinkerService
- **Chức năng**: Link actions với origin events
- **Tách từ**: Logic linking trong RelayerService
- **Lợi ích**: Logic phức tạp được tách riêng, dễ debug

#### HealthMonitoringService
- **Chức năng**: Theo dõi sức khỏe hệ thống
- **Tách từ**: Logic health check rải rác
- **Lợi ích**: Tập trung monitoring, dễ mở rộng

### 2. Refactored Services

#### RelayerRefactoredService
- Sử dụng các common services thay vì logic monolithic
- Giữ nguyên public API để backward compatibility
- Dễ test và maintain hơn

#### ProposerRefactoredService
- Mở rộng từ ProposerService cũ
- Thêm chức năng auto-proposal
- Sử dụng ConnectionManagerService để quản lý kết nối

## Cách sử dụng

### 1. Sử dụng Refactored Services

```typescript
// Sử dụng version refactored (recommended)
@Injectable()
export class SomeService {
  constructor(private relayer: RelayerRefactoredService) {}
}
```

### 2. Backward Compatibility

Legacy services vẫn có sẵn nếu cần:
```typescript
// Chỉ sử dụng khi cần backward compatibility
@Injectable()
export class SomeService {
  constructor(private relayer: RelayerService) {}
}
```

### 3. API Usage

Mặc định sử dụng refactored version:

```bash
# Refactored version (default)
GET /relayer/health

# Legacy version (backward compatibility)
GET /relayer/health?version=legacy

# Version info
GET /relayer/version/info
```

## Lợi ích của Refactor

### 1. Maintainability
- **Tách biệt concerns**: Mỗi service có 1 trách nhiệm duy nhất
- **Dễ debug**: Lỗi được isolate trong service cụ thể
- **Dễ test**: Mock từng service độc lập

### 2. Reusability
- **Common services**: Có thể tái sử dụng cho module khác
- **Modular design**: Dễ thêm/bớt tính năng

### 3. Scalability
- **Health monitoring**: Tập trung theo dõi system health
- **Connection management**: Quản lý kết nối hiệu quả hơn
- **Event processing**: Pipeline xử lý events có thể scale

### 4. Code Quality
- **Single Responsibility**: Mỗi class có 1 trách nhiệm
- **Dependency Injection**: Dễ mock và test
- **Type Safety**: Sử dụng interfaces chặt chẽ

## Migration Strategy

### Phase 1: Parallel Running (Hiện tại)
- Chạy song song 2 version
- Test refactored version với query parameter
- Monitor performance và stability

### Phase 2: Gradual Migration
- Chuyển từng endpoint sang version mới
- Update internal services để sử dụng refactored version
- Deprecate legacy endpoints

### Phase 3: Complete Migration
- Remove legacy code
- Update documentation
- Clean up unused dependencies

## Environment Variables

Các biến môi trường mới:

```bash
# Health Monitoring
HEALTH_CHECK_INTERVAL_MS=30000
HEARTBEAT_INTERVAL_MS=60000
IDLE_TIMEOUT_MS=300000

# Connection Management  
MAX_CONSECUTIVE_FAILURES=5
POLLING_INTERVAL_MS=4000
RPC_TIMEOUT_MS=30000
RPC_RETRY_COUNT=3

# Event Processing
SCAN_RANGE_BLOCKS=1000
BACKFILL_BLOCK_CHUNK=1500

# Proposer
PROPOSER_PRIVATE_KEY=0x...
PROPOSER_MONITORING_INTERVAL_MS=60000
```

## Testing

### Unit Tests
```bash
# Test individual services
npm test src/common/services/connection-manager.service.spec.ts
npm test src/common/services/event-storage.service.spec.ts
```

### Integration Tests
```bash
# Test refactored services
npm test src/modules/relayer/relayer-refactored.service.spec.ts
npm test src/modules/proposer/proposer-refactored.service.spec.ts
```

### API Tests
```bash
# Test both versions
curl "http://localhost:3000/relayer/health"
curl "http://localhost:3000/relayer/health?version=refactored"
```

## Monitoring

### Health Endpoints
- `GET /relayer/health?version=refactored` - Detailed health info
- `GET /proposer/health` - Proposer health
- `GET /health` - Overall system health

### Metrics
- Connection health per chain
- Event processing rates
- Action linking success rates
- Database performance

## Troubleshooting

### Common Issues

1. **Connection Issues**
   - Check `MAX_CONSECUTIVE_FAILURES` setting
   - Monitor connection health via API
   - Use `refreshProvider` if needed

2. **Event Processing Delays**
   - Check `SCAN_RANGE_BLOCKS` size
   - Monitor database performance
   - Check event processing pipeline

3. **Action Linking Failures**
   - Use repair endpoints to fix links
   - Check actionId computation consistency
   - Monitor retry mechanisms

### Debug Tools

```bash
# Check version info
GET /relayer/version/info

# Test action ID computation
GET /relayer/test/action-id/0/0x123...

# Repair broken links
GET /relayer/repair/links?version=refactored

# Health check
GET /relayer/health?version=refactored
```

## Next Steps

1. **Performance Testing**: So sánh performance 2 version
2. **Load Testing**: Test với high throughput
3. **Monitoring Setup**: Setup metrics và alerting
4. **Documentation**: Update API docs
5. **Training**: Train team về architecture mới