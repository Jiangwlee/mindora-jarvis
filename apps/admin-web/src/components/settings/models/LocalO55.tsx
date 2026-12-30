import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Progress, Select, Tag, Typography, message } from 'antd';
import { useState } from 'react';
import type { O55Source, O55Status } from '@cpmo/protocol';
import { apiGet, apiPost } from '../../../api/http';
import { PRECHECK_QUERY_KEY } from '../../../hooks/useSetupChecklist';
import { useMessages } from '../../../i18n/messages';
import type { ConfigNamespaceDescriptor } from '../../../types/api';
import { formatBytes } from '../../../utils/formatBytes';
import { activationPlan, commitSavedList, type SavedListPlan } from './savedListWrite';
import { endpointKey, isVoiceEntry, newEntryId, savedEntriesOf, savedListState, voiceRuntimeOf, type SavedVoiceEndpoint } from './savedModels';

const path = '/local/o55';
const queryKey = ['local-o55'];
const pending = (phase: O55Status['phase']) => !['ready', 'idle', 'error'].includes(phase);

export function localPlan(fresh: ConfigNamespaceDescriptor, endpoint: string, label: string, locked: string): SavedListPlan {
  if (savedListState(fresh, 'voice') !== 'editable') throw new Error(locked);
  const previous = savedEntriesOf(fresh, 'voice').filter(isVoiceEntry).find(item => endpointKey(item.backendWsUrl) === endpointKey(endpoint));
  const now = Date.now();
  const entry: SavedVoiceEndpoint = {
    id: newEntryId('voice'), label, createdAt: now, ...previous, updatedAt: now,
    provider: 'omni', dialect: 'semantic-v5', backendWsUrl: endpoint, tlsInsecureSkipVerify: false,
  };
  return activationPlan('voice', entry, now, { upsert: true });
}

export function LocalO55({ voice }: { voice: ConfigNamespaceDescriptor }) {
  const t = useMessages().settings.modelsPanel.localO55;
  const [source, setSource] = useState<O55Source>('auto');
  const client = useQueryClient();
  const mutating = useIsMutating({ mutationKey: queryKey }) > 0;
  const { data } = useQuery({
    queryKey, queryFn: () => apiGet<O55Status>(path), retry: false,
    // Resume status updates after a reload, even if another window started the deployment.
    refetchInterval: query => {
      const phase = query.state.data?.phase;
      if (mutating || !phase) return false;
      return pending(phase) ? 1200 : phase === 'ready' ? 5000 : false;
    },
  });
  const action = useMutation({
    mutationKey: queryKey,
    mutationFn: async (command: 'start' | 'stop' | 'use') => {
      let status = command === 'use' ? await apiGet<O55Status>(path)
        : await apiPost<O55Status>(path + '/' + command, command === 'start' ? { source } : undefined);
      client.setQueryData(queryKey, status);
      // Keep activation alive if the user closes Settings during the initial build.
      while (pending(status.phase) && (command === 'stop' ? status.phase === 'stopping' : status.phase !== 'stopping')) {
        await new Promise(resolve => setTimeout(resolve, 1200));
        status = await apiGet<O55Status>(path);
        client.setQueryData(queryKey, status);
      }
      if (status.phase === 'ready' && command !== 'stop') {
        await commitSavedList(client, 'voice', fresh => localPlan(fresh, status.endpoint, t.title, t.locked));
        void client.invalidateQueries({ queryKey: PRECHECK_QUERY_KEY });
        void message.success(t.activated);
      }
    },
  });
  if (!data?.supported) return null;
  const { phase } = data;
  const ready = phase === 'ready';
  const runtime = voiceRuntimeOf(voice);
  const active = runtime.backendWsUrl === data.endpoint && runtime.dialect === 'semantic-v5';
  const busy = pending(phase);
  const labels: Record<O55Source, string> = { auto: t.auto, modelscope: 'ModelScope', huggingface: 'Hugging Face', local: t.local };
  const chosen = ready || busy || source === 'auto' ? data.source : source;
  const directory = chosen === 'local' ? data.localDirectory : data.hubDirectory;
  const progress = data.download;
  return (
    <section className="cpm-model-section cpm-model-card cpm-card" aria-label={t.title}>
      <div className="cpm-model-section-head">
        <h3 className="cpm-model-section-title">{t.title}</h3>
        <Tag color={ready ? 'success' : phase === 'error' ? 'error' : busy ? 'processing' : 'default'} aria-live="polite">{t[phase]}</Tag>
        <span className="cpm-model-section-actions">
          {!busy && (!ready || !active) && (
            <Button type="primary" size="small" loading={mutating} onClick={() => action.mutate(ready ? 'use' : 'start')}>
              {ready ? t.use : t.deploy}
            </Button>
          )}
          {(ready || busy) && <Button size="small" disabled={phase === 'stopping'} onClick={() => action.mutate('stop')}>{t.stop}</Button>}
        </span>
      </div>
      <div className="cpm-model-card-desc">
        {ready ? <Typography.Text code copyable>{data.endpoint}</Typography.Text> : (
          <>
            {!busy && (
              <div style={{ marginBottom: 6 }}>
                {t.source}　<Select<O55Source> aria-label={t.source} size="small" style={{ width: 180 }}
                  value={source} onChange={setSource} disabled={mutating}
                  options={Object.entries(labels).map(([value, label]) => ({ value, label }))} />
              </div>
            )}
            {progress ? (
              <div aria-live="polite">
                {progress.source} · {formatBytes(progress.receivedBytes)} / {formatBytes(progress.totalBytes)}
                <Progress size="small" status="active" percent={Math.floor(100 * progress.receivedBytes / progress.totalBytes)} />
              </div>
            ) : !busy && (
              <div>{chosen === 'local' ? t.localHint : t.hubHint} {t.hint}</div>
            )}
          </>
        )}
        <div style={{ overflowWrap: 'anywhere' }}>GGUF · {directory ?? data.models}</div>
      </div>
      {(data.error || action.error) && <Alert showIcon type="error" message={data.error ?? action.error?.message} />}
    </section>
  );
}
