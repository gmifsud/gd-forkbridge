using System.Runtime.CompilerServices;

namespace ForkBridge.Alignment.Tests;

/// <summary>Isolates the test run from the developer's ForkBridge environment. FORKBRIDGE_ALIGNMENT_CONFIG takes
/// precedence over the fixture's forkbridge.alignment.yml (see AlignmentConfigLoader.ResolvePath), so a value left in
/// the shell would make the web endpoints load the developer's real profiles instead of the fixture's.</summary>
internal static class TestIsolation
{
    [ModuleInitializer]
    internal static void Init() => Environment.SetEnvironmentVariable("FORKBRIDGE_ALIGNMENT_CONFIG", null);
}
