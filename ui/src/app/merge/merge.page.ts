import { Component, computed, inject, OnInit, signal } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { Api } from '../api';
import { BusyVeil } from '../harmony/busy-veil';
import { MergeApi } from './merge-api';
import { MergeFileList } from './merge-file-list';
import { CommitPick, MergePlanPreview } from './merge-plan-preview';
import { RefLookup } from './ref-lookup';
import { ago, matches, MergeFilter, namespaceLabel, outcomeLabel, rows, short } from './merge-logic';
import type { DiffView, MergePlan, PlanCommit, PlanCommits, PlanFileView, RefInfo, RefListing, RefSelection, RepositorySummary } from './merge-models';

/** Merge tab: pick one configured repository, a source and a target branch (with explicit ref provenance), analyze
 *  the merge at pinned commits, review the outcome and changed files, then start an isolated merge session.
 *  URL state: /merge?alias=&plan= so a reload returns to the same analysis. */
@Component({
  selector: 'fb-merge-page',
  imports: [RouterLink, MergeFileList, BusyVeil, RefLookup, MergePlanPreview, NgTemplateOutlet],
  styles: [`
    :host { display: block; position: relative; }
    .sel { display: grid; grid-template-columns: 220px 1fr 1fr; gap: 12px; align-items: end; }
    @media (max-width: 1000px) { .sel { grid-template-columns: 1fr; } }
    .refpick label { margin: 6px 0 3px; }
    .prov { font-size: 11.5px; color: var(--muted); margin-top: 3px; min-height: 16px; }
    .hdr { font-size: 14px; margin: 6px 0; }
    .hdr code { font-size: 12px; }
    .outcome { display: inline-block; font-weight: 700; padding: 3px 10px; border-radius: 999px; }
    .tone-ok { background: var(--okbg); color: var(--ok); } .tone-warn { background: var(--warnbg); color: var(--warn); }
    .tone-bad { background: var(--badbg); color: var(--bad); } .tone-info { background: var(--infobg); color: var(--info); }
    .stats { display: flex; flex-wrap: wrap; gap: 18px; margin: 8px 0; font-size: 13px; }
    .stats b { font-size: 16px; display: block; }
    .stale { color: var(--warn); font-size: 12px; }
    details.commits { margin: 6px 0; }
    details.commits summary { cursor: pointer; font-weight: 600; font-size: 13px; }
    details.commits ul { list-style: none; margin: 6px 0 0; padding: 0; max-height: 320px; overflow: auto; border: 1px solid var(--line); border-radius: 6px; }
    details.commits li { display: flex; gap: 8px; align-items: baseline; padding: 3px 8px; border-bottom: 1px solid var(--line); font-size: 12.5px; }
    details.commits li:last-child { border-bottom: none; }
    details.commits .subj { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    details.commits .who, details.commits .when { color: var(--faint); font-size: 11.5px; white-space: nowrap; }
    .f-blocking { color: var(--bad); } .f-warning { color: var(--warn); } .f-info { color: var(--muted); }
  `],
  template: `
    <fb-busy-veil [active]="!!api.busy()" />
    <div [attr.inert]="api.busy() ? '' : null">
      <h2>Merge</h2>
      <p class="muted" style="margin-top: 0">Merge a <b>source</b> branch <b>into</b> a <b>target</b> branch of one repository. Analysis and resolution run in
        harness-owned storage at pinned commits; your checkout, its index, branch and remotes are never changed.</p>

      <div class="card">
        <div class="sel">
          <label>Repository
            <select [value]="alias()" (change)="pickRepo($any($event.target).value)" aria-label="Repository">
              <option value="">— choose —</option>
              @for (r of repos(); track r.alias) { <option [value]="r.alias" [disabled]="r.placeholder">{{ r.alias }}{{ r.placeholder ? ' (placeholder)' : '' }}</option> }
            </select>
          </label>
          <div class="refpick"><label for="merge-source">Source (merged from)</label>
            <fb-ref-lookup inputId="merge-source" label="Source branch" [refs]="listing()?.refs ?? []" [value]="source()" [disabled]="!listing()?.refs?.length"
              (valueChange)="source.set($event); persist()" />
            <div class="prov">@if (source(); as s) { {{ nsLabel(s.namespace) }} · <code>{{ sh(shaOf(s)) }}</code> }</div>
          </div>
          <div class="refpick"><label for="merge-target">Target (merged into)</label>
            <fb-ref-lookup inputId="merge-target" label="Target branch" [refs]="listing()?.refs ?? []" [value]="target()" [disabled]="!listing()?.refs?.length"
              (valueChange)="target.set($event); persist()" />
            <div class="prov">@if (target(); as t) { {{ nsLabel(t.namespace) }} · <code>{{ sh(shaOf(t)) }}</code> }</div>
          </div>
        </div>
        <div class="row">
          <button type="button" (click)="refresh(false)" [disabled]="!alias()">Refresh refs</button>
          <button type="button" class="small" (click)="refresh(true)" [disabled]="!alias()" title="Read your checkout's refs without contacting the remote">Offline refresh</button>
          <button type="button" (click)="swap()" [disabled]="!source() || !target()">Swap</button>
          <button type="button" class="primary" (click)="analyze()" [disabled]="!canAnalyze()">Analyze merge</button>
          @if (listing(); as l) {
            <span class="small" [class.stale]="l.freshness.stale" [class.muted]="!l.freshness.stale">
              @if (!l.mirrorExists) { Refs not loaded yet: refresh first. }
              @else if (l.freshness.refreshedAt) { Refs {{ l.freshness.offline ? 'read offline' : 'refreshed' }} {{ l.freshness.refreshedAt.slice(0, 19).replace('T', ' ') }} UTC{{ l.freshness.stale ? ' — stale' : '' }} }
              @else { Refs never refreshed by the merge workspace (stale). }
            </span>
          }
        </div>
        @if (source() && target() && same()) { <p class="warn small">Source and target are the same branch.</p> }
      </div>

      @if (plan(); as p) {
        <div class="card" data-testid="analysis">
          <div class="hdr">Repository <b>{{ p.repositoryAlias }}</b> · Merging <b>{{ p.source.name }}</b> &#64; <code>{{ sh(p.source.sha) }}</code> into <b>{{ p.target.name }}</b> &#64; <code>{{ sh(p.target.sha) }}</code></div>
          <div class="small muted">Source: {{ nsLabel(p.source.namespace) }} (<code>{{ p.source.fullRef }}</code>) · Target: {{ nsLabel(p.target.namespace) }} (<code>{{ p.target.fullRef }}</code>) · plan <code>{{ p.id }}</code></div>
          <div class="row"><span class="outcome" [class]="'outcome tone-' + outcome().tone" data-testid="outcome">{{ outcome().label }}</span><span class="muted">{{ outcome().text }}</span></div>
          @if (p.blockedReason) { <p class="warn">{{ p.blockedReason }}</p> }
          <div class="stats">
            <span><b>{{ p.counts.sourceOnlyCommits }}</b>source-only commits</span>
            <span><b>{{ p.counts.targetOnlyCommits }}</b>target-only commits</span>
            <span><b>{{ p.counts.changed }}</b>changed files</span>
            <span><b>{{ p.counts.autoMerged }}</b>auto-merged</span>
            <span><b>{{ p.counts.conflicted }}</b>conflicts</span>
            <span><b>{{ p.counts.unsupported }}</b>unsupported</span>
          </div>
          <div class="small muted">Merge base{{ p.mergeBases.length === 1 ? '' : 's' }}: @for (b of p.mergeBases; track b) { <code>{{ sh(b) }}</code> } @empty { none (unrelated histories) } · git {{ p.gitVersion }} · strategy ort, diff3 markers, rename detection on, directory renames off</div>
          @if (commits(); as c) {
            <details class="commits" data-testid="incoming-commits" [open]="c.incoming.length <= 20">
              <summary>Commits being merged ({{ c.incoming.length }}{{ c.truncated ? '+' : '' }})</summary>
              <ng-container *ngTemplateOutlet="commitList; context: { $implicit: c.incoming, empty: 'Nothing to merge.' }" />
            </details>
            @if (c.targetOnly.length) {
              <details class="commits" data-testid="target-commits">
                <summary>Commits only on {{ p.target.name }} ({{ c.targetOnly.length }}{{ c.truncated ? '+' : '' }})</summary>
                <ng-container *ngTemplateOutlet="commitList; context: { $implicit: c.targetOnly, empty: '' }" />
              </details>
            }
          }
          @for (f of p.findings; track f.code) { <div class="small" [class]="'f-' + f.severity">● {{ f.message }}</div> }
          <div class="row">
            @if (p.outcome !== 'UpToDate' && p.outcome !== 'Blocked') { <button type="button" class="primary" (click)="start()" data-testid="start-session">Start merge session</button> }
            @for (s of sessions(); track s.id) { <a [routerLink]="['/merge/sessions', s.id]" class="small">session {{ s.id }} ({{ s.state }})</a> }
          </div>
        </div>
        @if (p.entries.length) {
          <h3>Changes</h3>
          <p class="small muted">Read-only analysis: inspect any file to see what the merge changes and the commits behind it. Start a session to resolve conflicts.</p>
          <fb-merge-file-list [rows]="list()" [filter]="filter()" [query]="query()" [selected]="openId()" (filterChange)="filter.set($event)" (queryChange)="query.set($event)" (open)="openFile($event)" />
        }
      }
    </div>

    <ng-template #commitList let-list let-empty="empty">
      <ul>
        @for (c of asCommits(list); track c.sha) {
          <li><code>{{ c.sha.slice(0, 8) }}</code>@if (c.isMerge) { <span class="chip">merge</span> }<span class="subj" [title]="c.subject">{{ c.subject }}</span>
            <span class="who">{{ c.author }}</span><span class="when" [title]="c.date">{{ age(c.date) }}</span></li>
        } @empty { <li class="muted">{{ empty }}</li> }
      </ul>
    </ng-template>

    @if (openId() && plan()) {
      <fb-merge-plan-preview [v]="file()" [loading]="fileLoading()" [error]="fileError()" [index]="openIndex()" [count]="visibleIds().length"
        [commitDiff]="commitDiff()" [commitLoading]="commitLoading()" (close)="closeFile()" (navigate)="step($event)" (commit)="loadCommit($event)" />
    }
  `,
})
export class MergePage implements OnInit {
  readonly api = inject(Api);
  private readonly m = inject(MergeApi);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);

  readonly repos = signal<RepositorySummary[]>([]);
  readonly alias = signal('');
  readonly listing = signal<RefListing | null>(null);
  readonly source = signal<RefSelection | null>(null);
  readonly target = signal<RefSelection | null>(null);
  readonly plan = signal<MergePlan | null>(null);
  readonly sessions = signal<{ id: string; state: string }[]>([]);
  readonly filter = signal<MergeFilter>('all');
  readonly query = signal('');
  readonly commits = signal<PlanCommits | null>(null);
  readonly openId = signal<string | null>(null);
  readonly file = signal<PlanFileView | null>(null);
  readonly fileLoading = signal(false);
  readonly fileError = signal<string | null>(null);
  readonly commitDiff = signal<DiffView | null>(null);
  readonly commitLoading = signal(false);

  readonly same = computed(() => this.key(this.source()) === this.key(this.target()));
  readonly canAnalyze = computed(() => !!this.alias() && !!this.source() && !!this.target() && !this.same());
  readonly outcome = computed(() => outcomeLabel(this.plan()?.outcome ?? 'Blocked'));
  readonly list = computed(() => rows(this.plan()?.entries ?? []));
  readonly visibleIds = computed(() => this.list().filter((r) => matches(r, this.filter(), this.query())).map((r) => r.id));
  readonly openIndex = computed(() => Math.max(0, this.visibleIds().indexOf(this.openId() ?? '')));
  sh = short;
  asCommits = (x: unknown) => x as PlanCommit[];
  age(iso: string) { return ago(iso); }
  nsLabel = namespaceLabel;

  async ngOnInit() {
    await this.api.run('Loading repositories', async () => this.repos.set(await this.m.repositories()));
    const q = this.route.snapshot.queryParamMap;
    const ui = this.m.loadUi();
    const alias = q.get('alias') ?? ui.alias ?? '';
    if (alias) await this.pickRepo(alias, ui);
    const planId = q.get('plan');
    if (planId) await this.loadPlan(planId);
  }

  key(s: RefSelection | null) { return s ? `${s.namespace}:${s.name}` : ''; }
  shaOf(s: RefSelection): string | undefined { return this.listing()?.refs.find((r: RefInfo) => r.namespace === s.namespace && r.name === s.name)?.sha; }

  async pickRepo(alias: string, ui = this.m.loadUi()) {
    this.alias.set(alias); this.plan.set(null); this.commits.set(null); this.closeFile(); this.listing.set(null);
    this.source.set(ui.alias === alias ? ui.source ?? null : null);
    this.target.set(ui.alias === alias ? ui.target ?? null : null);
    if (!alias) return;
    await this.api.run('Loading refs', async () => this.listing.set(await this.m.refs(alias)));
    this.persist();
  }

  async refresh(offline: boolean) {
    try { await this.m.refresh(this.alias(), offline); } catch { return; }
    await this.api.run('Loading refs', async () => this.listing.set(await this.m.refs(this.alias())));
  }

  swap() { const s = this.source(); this.source.set(this.target()); this.target.set(s); this.persist(); }

  persist() { this.m.saveUi({ alias: this.alias(), source: this.source() ?? undefined, target: this.target() ?? undefined }); }

  async analyze() {
    let r: { planId: string } | undefined;
    try { r = await this.m.analyze(this.alias(), this.source()!, this.target()!); } catch { return; }
    await this.router.navigate([], { queryParams: { alias: this.alias(), plan: r.planId }, replaceUrl: true });
    await this.loadPlan(r.planId);
  }

  private async loadPlan(id: string) {
    await this.api.run('Loading analysis', async () => {
      this.closeFile(); this.commits.set(null);
      const p = await this.m.plan(id);
      this.plan.set(p);
      this.sessions.set(await this.m.planSessions(id));
      this.commits.set(await this.m.planCommits(id));
    });
  }

  // ---- read-only file preview ----------------------------------------------------------------
  async openFile(entryId: string) {
    const planId = this.plan()?.id; if (!planId) return;
    this.openId.set(entryId); this.commitDiff.set(null);
    this.fileLoading.set(true); this.fileError.set(null);
    try {
      const v = await this.m.planFile(planId, entryId);
      if (this.openId() === entryId) this.file.set(v); // ignore responses for a file the user already left
    } catch (e: any) { if (this.openId() === entryId) this.fileError.set(e.message ?? String(e)); }
    finally { if (this.openId() === entryId) this.fileLoading.set(false); }
  }

  closeFile() { this.openId.set(null); this.file.set(null); this.fileError.set(null); this.commitDiff.set(null); }

  async step(d: number) {
    const ids = this.visibleIds(); const i = ids.indexOf(this.openId() ?? '') + d;
    if (i >= 0 && i < ids.length) await this.openFile(ids[i]);
  }

  async loadCommit(c: CommitPick) {
    const planId = this.plan()?.id, entryId = this.openId(); if (!planId || !entryId) return;
    this.commitLoading.set(true); this.commitDiff.set(null); this.fileError.set(null);
    try {
      const d = await this.m.planCommitDiff(planId, entryId, c.sha);
      if (this.openId() === entryId) this.commitDiff.set(d);
    } catch (e: any) { if (this.openId() === entryId) this.fileError.set(e.message ?? String(e)); }
    finally { this.commitLoading.set(false); }
  }

  async start() {
    let r: { sessionId: string } | undefined;
    try { r = await this.m.createSession(this.plan()!.id); } catch { return; }
    await this.router.navigate(['/merge/sessions', r.sessionId]);
  }
}
