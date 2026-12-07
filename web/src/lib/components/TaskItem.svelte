<script lang="ts">
  import type { Executor } from '#lib/api/Executor.js';
  import type { Group } from '#lib/api/Group.js';
  import type { TaskView } from '#lib/api/TaskView.js';
  import { clock } from '#lib/clock.svelte.js';
  import { saveCompletion, undoCompletion } from '#lib/data.svelte.js';
  import {
    formatCadence,
    formatDue,
    formatDueAbsolute,
    formatInstant,
    formatInstantAbsolute,
    localDateTime,
  } from '#lib/format.js';
  import { m } from '#lib/paraglide/messages.js';
  import type { QueuedCompletion } from '#lib/queue.svelte.js';

  let {
    task,
    pending,
    group,
    executors,
    canComplete,
    oncomplete,
  }: {
    task: TaskView;
    /** A completion that hasn't reached the server yet. It is shown instead of the last one. */
    pending?: QueuedCompletion;
    /** Shown as a tag; absent for ungrouped tasks or when filtering on one group. */
    group?: Group;
    executors: Executor[];
    canComplete: boolean;
    /** Asks who did it and when. */
    oncomplete: () => void;
  } = $props();

  let busy = $state(false);
  let expanded = $state(false);
  let backdateTo = $state('');

  // Due date and order come from the server, so they only reflect a pending completion
  // once it is sent. Until then, show it was done rather than a stale due date.
  const last = $derived(pending ? { id: pending.id, ...pending.input } : task.last_completion);
  const overdue = $derived(task.overdue && !pending);
  const lastBy = $derived(executors.find((e) => e.id === last?.executor_id)?.name ?? '?');

  async function run(action: () => Promise<unknown>) {
    busy = true;
    try {
      await action();
    } finally {
      busy = false;
    }
  }

  function toggle() {
    expanded = !expanded;
    if (expanded && last) backdateTo = localDateTime(last.completed_at);
  }

  async function backdate(event: SubmitEvent) {
    event.preventDefault();
    if (!last || !backdateTo) return;
    const completedAt = new Date(backdateTo).getTime();
    // Replacing the completion under the same id is what moves it in time.
    const result = await saveCompletion({
      id: last.id,
      taskName: task.name,
      input: {
        task_id: last.task_id,
        executor_id: last.executor_id,
        completed_at: Math.min(completedAt, Date.now()),
      },
    });
    if (result !== 'failed') expanded = false;
  }

  async function undo() {
    if (!last) return;
    await undoCompletion(last.id, task.name);
    expanded = false;
  }
</script>

<article class:overdue class:pending={pending !== undefined}>
  <div class="row">
    <button class="summary" aria-expanded={expanded} disabled={!last} onclick={toggle}>
      <span class="name">
        {task.name}
        {#if task.priority > 0}
          <span class="priority" title={m.priority_value({ priority: task.priority })}>{'!'.repeat(task.priority)}</span>
        {/if}
        {#if group}
          <span
            class="group"
            class:colored={group.color !== null}
            title={group.name}
            style:--group-color={group.color ? `var(--${group.color})` : undefined}>{group.name}</span
          >
        {/if}
      </span>
      <span class="meta">
        {#if pending}
          <span class="sync">{m.waiting_to_sync()}</span>
        {:else if task.due}
          <time class="due" datetime={task.due} title={formatDueAbsolute(task.due)}
            >{formatDue(task.due, new Date(clock.now))}</time
          >
        {:else}
          <span class="due">{formatDue(task.due)}</span>
        {/if}
        · {formatCadence(task.cadence)}
        {#if last}
          ·
          <time datetime={new Date(last.completed_at).toISOString()} title={formatInstantAbsolute(last.completed_at)}
            >{m.completed_by({ when: formatInstant(last.completed_at, new Date(clock.now)), who: lastBy })}</time
          >
        {/if}
      </span>
    </button>
    <button
      class="complete"
      aria-label={m.mark_done({ name: task.name })}
      disabled={!canComplete}
      onclick={oncomplete}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M5 12.5l4.5 4.5L19 7.5" />
      </svg>
    </button>
  </div>

  {#if expanded && last}
    <form class="details" onsubmit={(e) => run(() => backdate(e))}>
      <label>
        {m.done_at()}
        <input type="datetime-local" bind:value={backdateTo} max={localDateTime(Date.now())} required />
      </label>
      <button type="submit" disabled={busy}>{m.change_time()}</button>
      <button type="button" class="danger" disabled={busy} onclick={() => run(undo)}>{m.undo()}</button>
    </form>
  {/if}
</article>

<style>
  article {
    border: 1px solid var(--border);
    border-left: 4px solid var(--border);
    border-radius: 0.5rem;
    background: var(--surface);
  }

  article.overdue {
    border-left-color: var(--danger);
  }

  article.pending {
    border-left-style: dashed;
    border-left-color: var(--accent);
  }

  .row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.5rem;
  }

  .summary {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    min-width: 0;
    padding: 0.25rem;
    border: none;
    background: none;
    text-align: left;
  }

  .summary:disabled {
    opacity: 1;
  }

  .name {
    font-size: 1.1rem;
    font-weight: 600;
  }

  .priority {
    color: var(--danger);
  }

  /* inline-block + nowrap so a pill that doesn't fit wraps whole instead of splitting its border. */
  .group {
    display: inline-block;
    max-width: calc(100% - 0.25rem);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    margin-left: 0.25rem;
    padding: 0.05rem 0.5rem;
    border: 1px solid var(--border);
    border-radius: 999px;
    color: var(--muted);
    font-size: 0.8rem;
    font-weight: normal;
    vertical-align: middle;
  }

  /* A faint fill under a stronger border, so both read as the same color but stay distinct. */
  .group.colored {
    border-color: color-mix(in srgb, var(--group-color) 70%, transparent);
    background: color-mix(in srgb, var(--group-color) 18%, transparent);
    color: var(--fg);
  }

  .meta {
    color: var(--muted);
    font-size: 0.9rem;
  }

  .sync {
    font-style: italic;
  }

  .overdue .due {
    color: var(--danger);
    font-weight: 600;
  }

  .complete {
    flex: none;
    width: 3rem;
    height: 3rem;
    display: grid;
    place-items: center;
    padding: 0;
    border-radius: 50%;
  }

  .complete svg {
    width: 1.5rem;
    height: 1.5rem;
    fill: none;
    stroke: currentColor;
    stroke-width: 2.5;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  .complete:not(:disabled):hover {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-fg);
  }

  .details {
    display: flex;
    flex-wrap: wrap;
    align-items: end;
    gap: 0.5rem;
    padding: 0 0.75rem 0.75rem;
  }

  .details label {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    color: var(--muted);
    font-size: 0.9rem;
  }
</style>
