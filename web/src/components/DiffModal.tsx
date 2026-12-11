import { useState } from 'react';
import { PackagePlus } from 'lucide-react';
import type { ConfigDiffFile } from '../../../shared/types';
import { safe } from '../lib/display';
import { Btn, Empty, Field, Modal, Notice } from './ui';

export function DiffModal({
  files,
  warnings,
  close,
  apply,
  busy,
  error,
}: {
  files: ConfigDiffFile[];
  warnings: string[];
  close: () => void;
  apply?: () => void;
  busy: boolean;
  error: string;
}) {
  const [idx, setIdx] = useState(0);
  const f = files[idx] ?? files[0];
  const changedCount = files.filter(file => file.before !== file.after).length;

  return (
    <Modal
      title="部署差异预览"
      eyebrow={`${changedCount} 个文件变更 · 密钥已脱敏`}
      close={close}
      busy={busy}
      className="diff-modal"
      footer={
        <>
          <Btn onClick={close} disabled={busy}>
            关闭预览
          </Btn>
          {apply && (
            <Btn tone="primary" icon={PackagePlus} disabled={busy} onClick={apply}>
              {busy ? '部署中…' : '确认部署'}
            </Btn>
          )}
        </>
      }
    >
      {error && <Notice error>{error}</Notice>}
      {warnings.map(w => (
        <div className="diff-warning" key={w}>
          {safe(w)}
        </div>
      ))}
      {f ? (
        <>
          <Field label="变更文件">
            <select value={idx} onChange={e => setIdx(+e.target.value)}>
              {files.map((file, i) => (
                <option key={file.path} value={i}>
                  {file.before === file.after ? '=' : file.before === null ? '+' : '~'} {file.path}
                </option>
              ))}
            </select>
          </Field>
          <div className="comparison">
            {(['before', 'after'] as const).map(side => (
              <section key={side}>
                <h3>{side === 'before' ? '当前内容' : '部署后内容'}</h3>
                <pre>{f[side] == null ? '（新建文件）' : safe(f[side])}</pre>
              </section>
            ))}
          </div>
        </>
      ) : (
        <Empty>所选目标暂无文件变更</Empty>
      )}
    </Modal>
  );
}
