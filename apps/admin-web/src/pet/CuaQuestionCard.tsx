import { useEffect, useState } from 'react';
import type { CuaAnswerMessage } from '@cpmo/protocol';
import type { CuaView } from './cua';

interface Props {
  question: NonNullable<CuaView['question']>;
  answer(id: string, reply: CuaAnswerMessage['reply']): boolean;
}

/** No autofocus: keep the target app in front until the user chooses to type. */
export function CuaQuestionCard({ question, answer }: Props) {
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { setPending(false); setError(''); }, [question]);
  useEffect(() => {
    if (!pending) return undefined;
    const timeout = window.setTimeout(() => {
      setError('没有收到回执，请重试');
      setPending(false);
    }, 4000);
    return () => window.clearTimeout(timeout);
  }, [pending]);
  function submit(reply: CuaAnswerMessage['reply']) {
    if (pending) return;
    if (!answer(question.id, reply)) return setError('连接暂不可用，请重试');
    setError('');
    setPending(true);
  }
  const text = draft.trim();
  return (
    <section className="pet-card cua-question" data-interactive role="dialog" aria-label="等待回复">
      <div className="pet-card-head">
        <span>{pending ? '正在提交…' : '等你回复'}</span>
        <div className="cua-question-actions">
          <button type="button" disabled={pending} title="跳过当前任务，保留后续队列" onClick={() => submit({ kind: 'skip' })}>跳过这步</button>
          <button type="button" disabled={pending} title="取消当前任务及排队操作" onClick={() => submit({ kind: 'cancel' })}>全部取消</button>
        </div>
      </div>
      <div className="cua-question-scroll">
        <div className="pet-card-body" aria-live="polite">{question.message}</div>
        {question.options.length > 0 && <div className="prompt-options">
          {question.options.map((label, index) => (
            <button type="button" className="prompt-option" key={index} disabled={pending} onClick={() => submit({ kind: 'option', index })}>
              <span aria-hidden>{index + 1}</span>{label}
            </button>
          ))}
        </div>}
      </div>
      <div className="prompt-input">
        <input aria-label="回复当前问题" placeholder="输入回复，或直接说" value={draft} maxLength={400} disabled={pending}
          onChange={e => setDraft(e.target.value)} onKeyDown={e => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && text) submit({ kind: 'text', text });
          }} />
        <button type="button" className="btn btn-primary btn-sm" disabled={!text || pending} onClick={() => submit({ kind: 'text', text })}>回复</button>
      </div>
      {error && <div className="pet-card-caption" role="alert">{error}</div>}
    </section>
  );
}
