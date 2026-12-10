using System.Text;
using ForkBridge.Merge.Git;

namespace ForkBridge.Merge.Resolution;

/// <summary>Display-only diffs in the harness mirror, run in the isolated git environment (no user diff drivers,
/// textconv or external diff). Output is capped at <see cref="MaxBytes"/> and flagged when truncated.</summary>
public static class BlobDiff
{
    public const int MaxBytes = 1024 * 1024;

    /// <summary>Blob-to-blob diff; null = absent side. Headers are relabelled with <paramref name="la"/>/<paramref name="lb"/>.</summary>
    public static async Task<DiffView> BlobsAsync(MergeGit git, string mirror, string? a, string? b, string la, string lb, CancellationToken ct)
    {
        if (a == b) return new DiffView("", false, false);
        var empty = (await git.CheckedAsync(mirror, ["hash-object", "-t", "blob", "--stdin"], [], ct: ct)).StdOut.Trim();
        var r = await git.RunAsync(mirror, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-U3", a ?? empty, b ?? empty], ct: ct);
        if (r.ExitCode is not (0 or 1)) return new DiffView("(diff unavailable)", false, false);
        var (text, truncated) = Cap(r.StdOutBytes);
        if (IsBinary(text)) return new DiffView("", false, true);
        var at = text.IndexOf("\n@@", StringComparison.Ordinal);
        var body = at >= 0 ? text[(at + 1)..] : text;
        return new DiffView($"--- {(a is null ? "/dev/null" : la)}\n+++ {(b is null ? "/dev/null" : lb)}\n" + body, truncated, false);
    }

    /// <summary>Tree-to-tree diff limited to the given paths (literal pathspecs), with rename detection.</summary>
    public static async Task<DiffView> TreesAsync(MergeGit git, string mirror, string from, string to, IReadOnlyList<string> paths, CancellationToken ct)
    {
        var r = await git.RunAsync(mirror, ["-c", "diff.renameLimit=0", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "-U3", "-M", from, to, "--", .. paths], ct: ct);
        if (r.ExitCode is not (0 or 1)) return new DiffView("(diff unavailable)", false, false);
        var (text, truncated) = Cap(r.StdOutBytes);
        return IsBinary(text) && !text.Contains("\n@@") ? new DiffView("", false, true) : new DiffView(text, truncated, false);
    }

    private static (string Text, bool Truncated) Cap(byte[] bytes)
        => (Encoding.UTF8.GetString(bytes, 0, Math.Min(bytes.Length, MaxBytes)), bytes.Length > MaxBytes);

    private static bool IsBinary(string text) => text.Contains("\nBinary files ") || text.StartsWith("Binary files ");
}
