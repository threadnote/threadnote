import type {CodeGraphWorksetStatusResultV1} from '@threadnote/graph/workset_catalog/workset';
import {Array as EffectArray} from 'effect';
import React from 'react';
import {findDefinitionMember, managerWorksetMemberLocation} from '../worksets_locations.js';
import type {ManagerWorksetDefinition} from './contracts.js';

export function WorksetStatusPanel(props: {
  readonly definition?: ManagerWorksetDefinition;
  readonly loading: boolean;
  readonly onRefresh: () => void;
  readonly status?: CodeGraphWorksetStatusResultV1;
  readonly statusError: string;
}): React.ReactElement {
  const status = props.status;
  return (
    <section className="worksets-card" aria-label="Workset readiness">
      <div className="worksets-section-head">
        <div>
          <p className="eyebrow">Published generation</p>
          <h3>Readiness and coverage</h3>
        </div>
        <button disabled={props.loading} onClick={props.onRefresh} type="button">
          {props.loading ? 'Checking…' : 'Refresh'}
        </button>
      </div>
      {props.statusError ? <p className="worksets-error">{props.statusError}</p> : null}
      {status ? (
        <>
          <div className="worksets-metrics">
            <Metric label="Catalog" value={status.catalog.state} />
            <Metric label="Current members" value={`${status.coverage.current}/${status.coverage.requested}`} />
            <Metric label="Bridge coverage" value={status.bridges?.coverage.state ?? 'unavailable'} />
            <Metric label="Exact bridges" value={String(status.bridges?.bridgeCount ?? 0)} />
          </div>
          {EffectArray.map(status.warnings, warning => (
            <p className="worksets-warning" key={warning}>
              {warning}
            </p>
          ))}
          <div className="worksets-member-grid">
            {EffectArray.map(status.members, member => {
              const definitionMember = findDefinitionMember(props.definition, member.project);
              return (
                <article key={member.project}>
                  <strong>{member.project}</strong>
                  <span className={`worksets-state is-${statusTone(member.state)}`}>{member.state}</span>
                  <small>{managerWorksetMemberLocation(definitionMember)}</small>
                  <small>
                    {member.reason ?? 'ready snapshot verified'}
                    {member.detail ? ` · code: ${member.detail.code}` : ''}
                    {member.detail?.recovery ? ` · recovery: ${member.detail.recovery}` : ''}
                    {member.detail ? ` · ${member.detail.retryable ? 'retryable' : 'not retryable'}` : ''}
                  </small>
                </article>
              );
            })}
          </div>
          {status.bridges ? (
            <p className="worksets-receipt">
              Resolver v{status.bridges.resolverVersion} · {status.bridges.coverage.repositoriesRead}/
              {status.bridges.coverage.repositoryCount} repositories read · {status.bridges.coverage.rejectionCount}{' '}
              rejected candidates
            </p>
          ) : null}
        </>
      ) : (
        <p className="worksets-muted">
          Select or refresh this workset to inspect readiness. Status never starts a build.
        </p>
      )}
    </section>
  );
}

/** With the code graph off a workset has no readiness: only its projects. */
export function WorksetMembersPanel(props: {readonly definition?: ManagerWorksetDefinition}): React.ReactElement {
  return (
    <section className="worksets-card" aria-label="Workset projects">
      <div className="worksets-section-head">
        <h3>Projects</h3>
      </div>
      <div className="worksets-member-grid">
        {EffectArray.map(props.definition?.members ?? [], member => (
          <article key={member.project}>
            <strong>{member.project}</strong>
            <small>{managerWorksetMemberLocation(member)}</small>
          </article>
        ))}
      </div>
    </section>
  );
}

export function Metric(props: {readonly label: string; readonly value: string}): React.ReactElement {
  return (
    <div>
      <span>{props.label}</span>
      <strong>{props.value}</strong>
    </div>
  );
}

export function statusTone(state: string): 'fail' | 'ok' | 'warn' {
  return state === 'current' || state === 'ready' ? 'ok' : state === 'failed' || state === 'missing' ? 'fail' : 'warn';
}
