import {isManagerAutomaticReview} from '../api/response_guards.js';
import React, {useRef, useState} from 'react';
import {ConsolidationModelPicker, useConsolidationModels} from '../consolidation_models.js';
import {api, errorMessage} from '../ui/support.js';
import {ReviewNotice} from '../review_presentation.js';
import type {ManagerAutomaticMemoryItem, ManagerAutomaticReview} from './topic_contracts.js';

/** Optional foreground generation reuses the selected-model UI and the existing bounded draft controller. */
export function AutomaticGenerate(props: {
  readonly project: string;
  readonly item: ManagerAutomaticMemoryItem;
  /** Also called when the form left the page during the request; the panel decides if the review still applies. */
  readonly onReady: (reviewId: string) => void;
  readonly disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [backend, setBackend] = useState<'local-ai' | 'effect-ai'>('local-ai');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // A status read can show the stored review before the answer; the form then stays for its progress or its error.
  const shown =
    (props.item.canGenerate && !props.item.reviewId && props.item.route === 'personal-review') ||
    busy ||
    (!!error && !props.item.reviewId);
  const model = useConsolidationModels(backend, open && shown, 'automaticMemoryModel');
  const owned = useRef(false);
  async function generate() {
    if (owned.current || props.disabled || !model.model) return;
    owned.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await api<ManagerAutomaticReview>(
        '/api/attention/automatic-review',
        {
          action: 'generate',
          project: props.project,
          uri: props.item.uri,
          expectedContentHash: props.item.targetHash,
          backend,
          modelId: model.model,
        },
        undefined,
        isManagerAutomaticReview,
      );
      if (
        result.kind !== 'automatic-memory-review' ||
        result.project !== props.project ||
        result.targetUri !== props.item.uri
      )
        throw new Error('The generated review does not match this exact memory. Refresh automatic updates.');
      props.onReady(result.reviewId);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      owned.current = false;
      setBusy(false);
    }
  }
  if (!shown) return null;
  return (
    <details className="review-disclosure" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>Generate now (optional)</summary>
      <p>
        Automatic preparation runs during normal use when enabled. This explicit request uses the selected model and the
        same bounded evidence checks; it never approves a memory.
      </p>
      <fieldset disabled={busy}>
        <label>
          Provider
          <select
            value={backend}
            onChange={event => {
              const value = event.target.value;
              if (value === 'local-ai' || value === 'effect-ai') setBackend(value);
            }}
          >
            <option value="local-ai">Local model</option>
            <option value="effect-ai">Configured remote provider</option>
          </select>
        </label>
        <ConsolidationModelPicker selection={model} disabled={busy} />
        {model.error ? <p role="alert">{model.error}</p> : null}
        <button type="button" disabled={props.disabled || busy || !model.model} onClick={() => void generate()}>
          {busy ? 'Preparing draft…' : 'Generate now'}
        </button>
      </fieldset>
      {busy ? <p role="status">Generating from the exact selected memory and source bounds…</p> : null}
      {error ? (
        <ReviewNotice title="Generation unavailable" tone="warning" role="alert">
          {error}
        </ReviewNotice>
      ) : null}
    </details>
  );
}
