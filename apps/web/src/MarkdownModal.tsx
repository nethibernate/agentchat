import { useEffect, useRef, useState } from 'react';
import { formatBytes, type GroupFileInfo } from '@agentchat/shared';
import { fetchGroupFileText } from './api.ts';
import { ago } from './parts.tsx';
import { Icon } from './Icon.tsx';
import { Modal } from './Modals.tsx';
import { MarkdownDoc } from './RichText.tsx';

export const MAX_MD_FILE_PREVIEW_BYTES = 2 * 1024 * 1024;

export const isMarkdownPath = (name: string | null | undefined): boolean =>
  !!name && /\.(?:md|markdown|mdx)$/i.test(name.trim());

export const canPreviewMarkdownFile = (f: Pick<GroupFileInfo, 'name' | 'size' | 'isImage'>): boolean =>
  !f.isImage && isMarkdownPath(f.name) && f.size <= MAX_MD_FILE_PREVIEW_BYTES;

function useCopyState() {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current !== null) clearTimeout(timer.current); }, []);
  const copy = (text: string) => {
    if (!navigator.clipboard?.writeText) return;
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1600);
    }).catch(() => {});
  };
  return { copied, copy };
}

export function DocModeBar({
  isMd, mode, onMode, copyText,
}: {
  isMd: boolean;
  mode: 'preview' | 'source';
  onMode: (m: 'preview' | 'source') => void;
  copyText?: string;
}) {
  const { copied, copy } = useCopyState();
  if (!isMd && copyText === undefined) return null;
  return (
    <div className="doc-toolbar">
      {isMd ? (
        <div className="doc-seg" role="tablist" aria-label="查看方式">
          <button type="button" role="tab" aria-selected={mode === 'preview'} className={mode === 'preview' ? 'on' : ''} onClick={() => onMode('preview')}>
            <Icon name="eye" />渲染预览
          </button>
          <button type="button" role="tab" aria-selected={mode === 'source'} className={mode === 'source' ? 'on' : ''} onClick={() => onMode('source')}>
            <Icon name="file" />源文件
          </button>
        </div>
      ) : <span />}
      {copyText !== undefined && (
        <button type="button" className="btn sm ghost" disabled={!copyText} onClick={() => copy(copyText)}>
          {copied ? <><Icon name="check" />已复制</> : '复制内容'}
        </button>
      )}
    </div>
  );
}

export function MarkdownFileModal({
  groupId,
  file,
  deleted = false,
  onClose,
}: {
  groupId: string;
  file: Pick<GroupFileInfo, 'id' | 'name' | 'size'> & { uploadedBy?: string; createdAt?: number };
  deleted?: boolean;
  onClose: () => void;
}) {
  const [body, setBody] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [mode, setMode] = useState<'preview' | 'source'>('preview');
  const dlUrl = `/api/groups/${encodeURIComponent(groupId)}/files/${encodeURIComponent(file.id)}`;

  useEffect(() => {
    const ac = new AbortController();
    setBody(null);
    setError('');
    setMode('preview');
    fetchGroupFileText(groupId, file.id, ac.signal)
      .then(text => setBody(text))
      .catch(e => { if (!ac.signal.aborted) setError((e as Error).message); });
    return () => ac.abort();
  }, [groupId, file.id]);

  const sub = [
    formatBytes(file.size),
    file.uploadedBy,
    file.createdAt ? ago(file.createdAt) : '',
    '聊天文件（只读）',
  ].filter(Boolean).join(' · ');

  return (
    <Modal title={file.name} className="doc-modal" onClose={onClose} sub={sub}>
      {deleted && <div className="warn-box">该文件已被删除，无法再下载。</div>}
      {error && <div className="error">{error}</div>}
      <DocModeBar isMd mode={mode} onMode={setMode} copyText={body ?? undefined} />
      <div className="doc-view">
        {mode === 'preview' ? (
          <div className="doc-md-wrap">
            {body === null ? <div className="doc-empty">{error ? '无法预览此文件' : '读取中…'}</div>
              : body.trim() ? <MarkdownDoc text={body} />
              : <div className="doc-empty">（空）</div>}
          </div>
        ) : (
          <pre className="doc-body">{body === null ? (error ? '无法预览此文件' : '读取中…') : body || '（空）'}</pre>
        )}
      </div>
      <div className="modal-foot">
        <span className="grow" />
        {!deleted && <a className="btn" href={dlUrl} download={file.name}><Icon name="download" />下载原文件</a>}
        <button type="button" className="btn primary" onClick={onClose}>关闭</button>
      </div>
    </Modal>
  );
}
