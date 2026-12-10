import { Component, effect, HostListener, input, output, signal } from '@angular/core';
import { UnifiedDiff } from '../shared/diff/unified-diff';
import { shortcutAllowed } from '../shared/keyboard';
import { ago, conflictLabel, lineStat, short, statusLabel } from './merge-logic';
import type { DiffView, PlanCommit, PlanFileView } from './merge-models';

type Tab = 'incoming' | 'source' | 'target' | 'history';
export interface CommitPick { sha: string; }

/** Read-only preview of one file of a merge analysis (no session): what the merge changes in the target, each side's
 *  change since the merge base, and the commits on each side that touched the file. Selecting a commit shows that
 *  commit's change to the file. Keys: ← / → (or K / J) previous / next file, 1–4 tabs, Esc close. */
@Component({
  selector: 'fb-merge-plan-preview',
  imports: [UnifiedDiff],
  styles: [`
    .panel-x { width: 96vw; max-width: 1500px; height: 92vh; }
    .meta { display: flex; flex-wrap: wrap; gap: 4px 18px; margin-top: 4px; font-size: 12px; color: var(--muted); }
    .note { margin-top: 8px; padding: 6px 10px; border-radius: 6px; background: var(--warnbg); color: var(--warn); font-size: 12.5px; }
    .lbl-src { color: var(--accent-soft); } .lbl-tgt { color: var(--ok); }
    .hist { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    @media (max-width: 1000px) { .hist { grid-template-columns: 1fr; } }
    .hist h4 { margin: 4px 0 6px; font-size: 13px; }
    .commits { list-style: none; margin: 0; padding: 0; border: 1px solid var(--line); border-radius: 6px; max-height: 28vh; overflow: auto; }
    .commits li { display: flex; gap: 8px; align-items: baseline; padding: 4px 8px; border-bottom: 1px solid var(--line); cursor: pointer; font-size: 12.5px; }
    .commits li:last-child { border-bottom: none; }
    .commits li.sel { background: var(--infobg); }
    .commits li:focus-visible { outline: 2px solid rgba(249,115,22,.5); outline-offset: -2px; }
    .commits .subj { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .commits .who, .commits .when, .commits .st { color: var(--faint); font-size: 11.5px; white-space: nowrap; }
    .commit-diff { margin-top: 10px; }
    .err { margin-top: 8px; padding: 8px 10px; border-radius: 6px; background: var(--badbg); color: var(--bad); font-size: 12.5px; }
    kbd { font: 11px var(--mono); border: 1px solid var(--line); border-bottom-width: 2px; border-radius: 4px; padding: 0 4px; color: var(--ink3); }
    .keys { font-size: 11px; color: var(--faint); }
  `],
  template: `
    <div class="diff-modal-backdrop" (click)="close.emit()">
      <div class="diff-modal-panel panel-x" (click)="$event.stopPropagation()" role="dialog" aria-modal="true" aria-label="Merge preview">
        <div class="diff-modal-header">
          <div class="diff-modal-title-wrap">
            <div class="row" style="margin: 0">
              <strong>Merge preview</strong>
              @if (v(); as x) {
                <span class="chip">{{ x.entry.status === 'Conflicted' ? conflict(x.entry.conflict, x.entry.binary) : status(x) }}</span>
                @if (stat(x.entry.added, x.entry.deleted); as s) { <span class="chip">{{ s }}</span> }
                <span class="small muted">read-only</span>
              }
            </div>
            @if (v(); as x) {
              <div class="meta"><span><b>Path:</b> <code>{{ x.entry.path }}</code></span>@if (x.entry.oldPath) { <span>was <code>{{ x.entry.oldPath }}</code></span> }</div>
              <div class="meta">
                <span class="lbl-src"><b>Source</b> {{ x.sourceLabel }} <code>{{ sh(x.entry.source?.sha) }}</code></span>
                <span class="lbl-tgt"><b>Target</b> {{ x.targetLabel }} <code>{{ sh(x.entry.target?.sha) }}</code></span>
                <span><b>Base</b> <code>{{ sh(x.entry.base?.sha) }}</code></span>
              </div>
            }
          </div>
          <div class="diff-modal-actions">
            <button type="button" class="small" [disabled]="index() <= 0" (click)="navigate.emit(-1)" title="Previous file (← or K)">← Prev</button>
            <span class="small muted">{{ index() + 1 }} / {{ count() }}</span>
            <button type="button" class="small" [disabled]="index() >= count() - 1" (click)="navigate.emit(1)" title="Next file (→ or J)">Next →</button>
            <button type="button" class="small" (click)="close.emit()" title="Close (Esc)">✕ Close</button>
          </div>
        </div>
        @if (error(); as e) { <div class="err" role="alert">{{ e }}</div> }
        @if (v(); as x) {
          @if (x.incomingNote) { <div class="note">{{ x.incomingNote }}</div> }
          @for (msg of x.entry.messages; track $index) { <div class="small muted">{{ msg }}</div> }
        }
        <nav class="tabs sub-tabs" style="margin: 8px 0">
          <button type="button" [class.active]="tab() === 'incoming'" (click)="tab.set('incoming')">Incoming change (target → result)</button>
          <button type="button" [class.active]="tab() === 'source'" (click)="tab.set('source')">Source changes (base → {{ v()?.sourceLabel }})</button>
          <button type="button" [class.active]="tab() === 'target'" (click)="tab.set('target')">Target changes (base → {{ v()?.targetLabel }})</button>
          <button type="button" [class.active]="tab() === 'history'" (click)="tab.set('history')">History ({{ (v()?.sourceHistory?.length ?? 0) + (v()?.targetHistory?.length ?? 0) }})</button>
          <span class="keys" style="margin-left: auto; align-self: center"><kbd>←</kbd> <kbd>→</kbd> files · <kbd>1</kbd>–<kbd>4</kbd> tabs · <kbd>Esc</kbd> close</span>
        </nav>
        <div class="diff-modal-body">
          @if (loading() || !v()) {
            <div class="loading muted" style="padding: 24px">Loading…</div>
          } @else if (tab() === 'incoming') {
            <fb-unified-diff [diff]="v()!.incoming.diff" [truncated]="v()!.incoming.truncated"
              [empty]="v()!.incomingNote ? 'No automatic result: this file conflicts.' : v()!.incoming.binary ? 'Binary change.' : 'The merge does not change this file in the target.'" />
          } @else if (tab() === 'source') {
            <fb-unified-diff [diff]="v()!.sourceChanges.diff" [truncated]="v()!.sourceChanges.truncated" [empty]="v()!.sourceChanges.binary ? 'Binary change.' : 'The source did not change this file.'" />
          } @else if (tab() === 'target') {
            <fb-unified-diff [diff]="v()!.targetChanges.diff" [truncated]="v()!.targetChanges.truncated" [empty]="v()!.targetChanges.binary ? 'Binary change.' : 'The target did not change this file.'" />
          } @else {
            <div class="hist">
              <div>
                <h4 class="lbl-src">Being merged — commits on {{ v()!.sourceLabel }} ({{ v()!.sourceHistory.length }})</h4>
                <ul class="commits" aria-label="Source commits touching this file">
                  @for (c of v()!.sourceHistory; track c.sha) {
                    <li tabindex="0" [class.sel]="c.sha === picked()" (click)="pick(c)" (keydown.enter)="pick(c)" [attr.data-sha]="c.sha">
                      <code>{{ c.sha.slice(0, 8) }}</code><span class="subj" [title]="c.subject">{{ c.subject }}</span>
                      <span class="st">{{ stat(c.added, c.deleted) }}</span><span class="who">{{ c.author }}</span><span class="when" [title]="c.date">{{ age(c.date) }}</span>
                    </li>
                  } @empty { <li class="muted" style="cursor: default">No source commits touched this file.</li> }
                </ul>
              </div>
              <div>
                <h4 class="lbl-tgt">Already on {{ v()!.targetLabel }} only ({{ v()!.targetHistory.length }})</h4>
                <ul class="commits" aria-label="Target commits touching this file">
                  @for (c of v()!.targetHistory; track c.sha) {
                    <li tabindex="0" [class.sel]="c.sha === picked()" (click)="pick(c)" (keydown.enter)="pick(c)" [attr.data-sha]="c.sha">
                      <code>{{ c.sha.slice(0, 8) }}</code><span class="subj" [title]="c.subject">{{ c.subject }}</span>
                      <span class="st">{{ stat(c.added, c.deleted) }}</span><span class="who">{{ c.author }}</span><span class="when" [title]="c.date">{{ age(c.date) }}</span>
                    </li>
                  } @empty { <li class="muted" style="cursor: default">The target has no commits of its own touching this file.</li> }
                </ul>
              </div>
            </div>
            @if (v()!.historyTruncated) { <p class="small muted">Only the most recent commits are listed.</p> }
            <div class="commit-diff">
              @if (picked()) {
                @if (commitLoading()) { <div class="loading muted">Loading commit…</div> }
                @else { <fb-unified-diff [diff]="commitDiff()?.diff ?? ''" [truncated]="!!commitDiff()?.truncated" [empty]="commitDiff()?.binary ? 'Binary change.' : 'This commit has no textual change to the file (e.g. a merge commit).'" /> }
              } @else { <div class="empty-diff-note muted">Select a commit to see its change to this file.</div> }
            </div>
          }
        </div>
      </div>
    </div>
  `,
})
export class MergePlanPreview {
  readonly v = input<PlanFileView | null>(null);
  readonly loading = input(false);
  readonly index = input(0);
  readonly count = input(0);
  readonly commitDiff = input<DiffView | null>(null);
  readonly commitLoading = input(false);
  readonly error = input<string | null>(null);
  readonly close = output<void>();
  readonly navigate = output<number>();
  readonly commit = output<CommitPick>();

  readonly tab = signal<Tab>('incoming');
  readonly picked = signal<string | null>(null);
  private loadedId = '';
  sh = short;
  stat = lineStat;
  conflict = conflictLabel;

  constructor() {
    // A different file resets the commit selection; conflicts open on the side-by-side changes (no automatic result).
    effect(() => {
      const x = this.v(); if (!x || x.entry.id === this.loadedId) return;
      this.loadedId = x.entry.id;
      this.picked.set(null);
      if (x.incomingNote && this.tab() === 'incoming') this.tab.set('source');
    });
  }

  status(x: PlanFileView) { return statusLabel({ status: x.entry.status, conflict: x.entry.conflict, entry: x.entry }); }
  age(iso: string) { return ago(iso); }

  pick(c: PlanCommit) { this.picked.set(c.sha); this.commit.emit({ sha: c.sha }); }

  @HostListener('document:keydown', ['$event'])
  onKey(e: KeyboardEvent) {
    if (e.key === 'Escape') { e.preventDefault(); this.close.emit(); return; }
    if (!shortcutAllowed(e)) return;
    const tabs: Tab[] = ['incoming', 'source', 'target', 'history'];
    if (e.key === 'ArrowRight' || e.key === 'j') { e.preventDefault(); if (this.index() < this.count() - 1) this.navigate.emit(1); }
    else if (e.key === 'ArrowLeft' || e.key === 'k') { e.preventDefault(); if (this.index() > 0) this.navigate.emit(-1); }
    else if (/^[1-4]$/.test(e.key)) this.tab.set(tabs[+e.key - 1]);
  }
}
