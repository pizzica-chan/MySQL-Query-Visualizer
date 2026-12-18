interface SampleLoadButtonsProps {
  onSelect: () => void;
  onUpdate: () => void;
  onUnion: () => void;
  onDelete: () => void;
  /** DDL のサンプルを読み込む。SQL 前後比較では DDL を比べないので渡さない */
  onDdl?: () => void;
}

const SAMPLES = [
  { id: 'select', label: 'SELECT', title: 'SELECT のサンプル SQL を読み込む', handler: 'onSelect' as const },
  { id: 'union', label: 'UNION', title: 'UNION のサンプル SQL を読み込む', handler: 'onUnion' as const },
  { id: 'update', label: 'UPDATE', title: 'UPDATE のサンプル SQL を読み込む', handler: 'onUpdate' as const },
  { id: 'delete', label: 'DELETE', title: 'DELETE のサンプル SQL を読み込む', handler: 'onDelete' as const },
  { id: 'ddl', label: 'DDL', title: 'DDL（CREATE TABLE と ALTER TABLE）のサンプルを読み込む', handler: 'onDdl' as const },
] as const;

export function SampleLoadButtons({
  onSelect,
  onUpdate,
  onUnion,
  onDelete,
  onDdl,
}: SampleLoadButtonsProps) {
  const handlers = { onSelect, onUpdate, onUnion, onDelete, onDdl };

  return (
    <div className="sample-load">
      <span className="sample-load-label">サンプル SQL</span>
      <div className="sample-load-buttons">
        {SAMPLES.filter((sample) => handlers[sample.handler]).map((sample) => (
          <button
            key={sample.id}
            type="button"
            className="btn btn--ghost sample-load-btn"
            onClick={handlers[sample.handler]}
            title={sample.title}
          >
            {sample.label}
          </button>
        ))}
      </div>
    </div>
  );
}
