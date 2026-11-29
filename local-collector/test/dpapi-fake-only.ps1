param([Parameter(Mandatory = $true)][ValidateSet('Protect','Unprotect')][string] $Action)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$VerbosePreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
$InformationPreference = 'SilentlyContinue'
$data = $null
$result = $null
$buffer = $null
$chunk = $null
try {
    Add-Type -AssemblyName System.Security
    $stdin = [Console]::OpenStandardInput()
    $stdout = [Console]::OpenStandardOutput()
    $buffer = New-Object IO.MemoryStream
    $chunk = New-Object byte[] 256
    while (($count = $stdin.Read($chunk, 0, $chunk.Length)) -gt 0) {
        if ($buffer.Length + $count -gt 4096) { throw 'invalid' }
        $buffer.Write($chunk, 0, $count)
    }
    $data = $buffer.ToArray()
    $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
    $entropy = [Text.Encoding]::ASCII.GetBytes('NBA 52D.71 synthetic DPAPI test only')
    $prefix = [Text.Encoding]::ASCII.GetBytes('fake-52d71-secret-')
    if ($Action -eq 'Unprotect') {
        $result = [Security.Cryptography.ProtectedData]::Unprotect($data, $entropy, $scope)
        $plain = $result
    } else {
        $plain = $data
    }
    if ($plain.Length -ne $prefix.Length + 32) { throw 'invalid' }
    for ($i = 0; $i -lt $prefix.Length; $i++) {
        if ($plain[$i] -ne $prefix[$i]) { throw 'invalid' }
    }
    for ($i = $prefix.Length; $i -lt $plain.Length; $i++) {
        $b = $plain[$i]
        if (($b -lt 48 -or $b -gt 57) -and ($b -lt 97 -or $b -gt 102)) { throw 'invalid' }
    }
    if ($Action -eq 'Protect') {
        $result = [Security.Cryptography.ProtectedData]::Protect($data, $entropy, $scope)
    }
    if ($result.Length -lt 1 -or $result.Length -gt 4096) { throw 'invalid' }
    $stdout.Write($result, 0, $result.Length)
    $stdout.Flush()
} catch {
    [Console]::Error.WriteLine('SYNTHETIC_DPAPI_UNAVAILABLE')
    exit 1
} finally {
    if ($null -ne $data) { [Array]::Clear($data, 0, $data.Length) }
    if ($null -ne $result) { [Array]::Clear($result, 0, $result.Length) }
    if ($null -ne $chunk) { [Array]::Clear($chunk, 0, $chunk.Length) }
    if ($null -ne $buffer) {
        $backing = $buffer.GetBuffer()
        [Array]::Clear($backing, 0, $backing.Length)
        $buffer.Dispose()
    }
}
