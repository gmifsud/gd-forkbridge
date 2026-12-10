using ForkBridge.Merge.Git;
using ForkBridge.Merge.Model;

namespace ForkBridge.Merge.Tests;

/// <summary>Session-free preview of an analysis: incoming commits, per-file diffs and per-file history. Read-only.</summary>
public class PlanPreviewTests
{
    private static CancellationToken Ct => CancellationToken.None;

    [Fact]
    public async Task Commit_lists_cover_both_sides_newest_first()
    {
        using var fx = new MergeFixture();
        fx.OnBranch("feature/c", "develop", "src one", ("src/a.txt", "a\n"));
        fx.OnBranch("feature/c", "develop", "src two", ("src/b.txt", "b\n"));
        fx.OnBranch("develop", "develop", "tgt one", ("src/keep.txt", "kept\n"));
        var (_, m) = fx.Engines();
        var plan = await fx.AnalyzeAsync(m, "feature/c", "develop");

        var c = await m.PlanCommitsAsync(plan.Id, Ct);
        Assert.Equal(plan.Counts.SourceOnlyCommits, c.Incoming.Count);
        Assert.Equal(["src two", "src one"], c.Incoming.Select(x => x.Subject));
        Assert.Equal(["tgt one"], c.TargetOnly.Select(x => x.Subject));
        Assert.All(c.Incoming, x => { Assert.Equal("Fixture", x.Author); Assert.False(x.IsMerge); Assert.Single(x.Parents); });
        Assert.False(c.Truncated);
    }

    [Fact]
    public async Task Clean_incoming_file_shows_its_diff_stats_and_history()
    {
        using var fx = new MergeFixture();
        fx.OnBranch("feature/c", "develop", "edit shared", ("src/shared.txt", "ONE\ntwo\nthree\nfour\nfive\nsix\n"));
        fx.OnBranch("feature/c", "develop", "unrelated", ("src/other.txt", "o\n"));
        fx.OnBranch("develop", "develop", "tgt", ("src/keep.txt", "kept\n"));
        var (_, m) = fx.Engines();
        var plan = await fx.AnalyzeAsync(m, "feature/c", "develop");
        var e = plan.Entries.Single(x => x.Path == "src/shared.txt");
        Assert.Equal((2, 1), (e.Added, e.Deleted));

        var v = await m.PlanFileAsync(plan.Id, e.Id, Ct);
        Assert.Contains("+ONE", v.Incoming.Diff);
        Assert.Contains("-one", v.Incoming.Diff);
        Assert.Contains("+six", v.SourceChanges.Diff);
        Assert.Equal("", v.TargetChanges.Diff);
        Assert.Null(v.IncomingNote);
        var h = Assert.Single(v.SourceHistory);
        Assert.Equal("edit shared", h.Subject);
        Assert.Equal((2, 1), (h.Added, h.Deleted));
        Assert.Empty(v.TargetHistory);

        var d = await m.PlanCommitFileDiffAsync(plan.Id, e.Id, h.Sha, Ct);
        Assert.Contains("+ONE", d.Diff);
        Assert.DoesNotContain("other.txt", d.Diff);
    }

    [Fact]
    public async Task Auto_merged_file_has_history_on_both_sides()
    {
        using var fx = new MergeFixture();
        fx.OnBranch("feature/c", "develop", "src side", ("src/shared.txt", "ONE\ntwo\nthree\nfour\nfive\n"));
        fx.OnBranch("develop", "develop", "tgt side", ("src/shared.txt", "one\ntwo\nthree\nfour\nFIVE\n"));
        var (_, m) = fx.Engines();
        var plan = await fx.AnalyzeAsync(m, "feature/c", "develop");
        var e = plan.Entries.Single(x => x.Path == "src/shared.txt");
        Assert.Equal(EntryStatus.AutoMerged, e.Status);

        var v = await m.PlanFileAsync(plan.Id, e.Id, Ct);
        Assert.Contains("+ONE", v.Incoming.Diff);
        Assert.DoesNotContain("FIVE", v.Incoming.Diff.Split('\n').Where(l => l.StartsWith('+') || l.StartsWith('-')));
        Assert.Equal("src side", Assert.Single(v.SourceHistory).Subject);
        Assert.Equal("tgt side", Assert.Single(v.TargetHistory).Subject);
        Assert.Equal(plan.ResultTree, await m.Git.TryRevParseAsync(m.Store.Core.MirrorDir("app"), $"refs/fb/merge/plans/{plan.Id}/result"));
    }

    [Fact]
    public async Task Conflicted_file_shows_both_sides_but_no_incoming_result()
    {
        using var fx = new MergeFixture();
        fx.OnBranch("feature/x", "develop", "src", ("src/shared.txt", "one\nSRC\nthree\nfour\nfive\n"));
        fx.OnBranch("develop", "develop", "tgt", ("src/shared.txt", "one\nTGT\nthree\nfour\nfive\n"));
        var (_, m) = fx.Engines();
        var plan = await fx.AnalyzeAsync(m, "feature/x", "develop");
        var e = Assert.Single(plan.Entries);

        var v = await m.PlanFileAsync(plan.Id, e.Id, Ct);
        Assert.Equal("", v.Incoming.Diff);
        Assert.NotNull(v.IncomingNote);
        Assert.Contains("+SRC", v.SourceChanges.Diff);
        Assert.Contains("+TGT", v.TargetChanges.Diff);
        Assert.Single(v.SourceHistory);
        Assert.Single(v.TargetHistory);
    }

    [Fact]
    public async Task History_includes_commits_before_a_rename()
    {
        using var fx = new MergeFixture();
        fx.OnBranch("feature/r", "develop", "edit before rename", ("src/keep.txt", "keep\nmore\n"));
        MergeFixture.Git(fx.Checkout, "mv", "src/keep.txt", "src/kept.txt");
        fx.Commit("rename"); fx.Push("feature/r");
        fx.OnBranch("develop", "develop", "tgt", ("README.md", "# app!\n"));
        var (_, m) = fx.Engines();
        var plan = await fx.AnalyzeAsync(m, "feature/r", "develop");
        var e = plan.Entries.Single(x => x.Path == "src/kept.txt");
        Assert.Equal("src/keep.txt", e.OldPath);

        var v = await m.PlanFileAsync(plan.Id, e.Id, Ct);
        Assert.Equal(["rename", "edit before rename"], v.SourceHistory.Select(x => x.Subject));
    }

    [Fact]
    public async Task Commit_diff_only_accepts_commits_from_the_files_history()
    {
        using var fx = new MergeFixture();
        var unrelated = fx.OnBranch("feature/c", "develop", "other", ("src/other.txt", "o\n"));
        fx.OnBranch("feature/c", "develop", "shared", ("src/shared.txt", "x\n"));
        var (_, m) = fx.Engines();
        var plan = await fx.AnalyzeAsync(m, "feature/c", "develop");
        var e = plan.Entries.Single(x => x.Path == "src/shared.txt");
        var before = fx.Snapshot();

        var nf = await Assert.ThrowsAsync<MergeException>(() => m.PlanCommitFileDiffAsync(plan.Id, e.Id, unrelated, Ct));
        Assert.Equal(MergeErrorKind.NotFound, nf.Kind);
        var bad = await Assert.ThrowsAsync<MergeException>(() => m.PlanCommitFileDiffAsync(plan.Id, e.Id, "--output=x", Ct));
        Assert.Equal(MergeErrorKind.Usage, bad.Kind);
        var missing = await Assert.ThrowsAsync<MergeException>(() => m.PlanFileAsync(plan.Id, "e0000000000000000", Ct));
        Assert.Equal(MergeErrorKind.NotFound, missing.Kind);

        await m.PlanCommitsAsync(plan.Id, Ct);
        await m.PlanFileAsync(plan.Id, e.Id, Ct);
        Assert.Equal(before, fx.Snapshot());
    }
}
