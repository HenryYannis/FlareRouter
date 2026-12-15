-- FlareRouter 迁移 0008：api_keys 增加 sort_order 排序字段
ALTER TABLE api_keys ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;

-- 按现有默认展示顺序（created_at DESC）初始化已有密钥排序
UPDATE api_keys
SET sort_order = (
  SELECT COUNT(*)
  FROM api_keys AS newer
  WHERE newer.created_at > api_keys.created_at
     OR (newer.created_at = api_keys.created_at AND newer.id > api_keys.id)
);
