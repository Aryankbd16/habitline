# Run once from a private Windows PowerShell terminal. Existing files are preserved.
param([ValidateSet('production','preview2')][string]$Target = 'production')
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$dest = Join-Path $root $(if ($Target -eq 'production') { '.env' } else { '.env.preview2' })
$prefix = if ($Target -eq 'production') { 'ANDROID' } else { 'PREVIEW2' }
$aliasName = if ($Target -eq 'production') { 'habitline-release' } else { 'habitline-preview2' }
$store = (Resolve-Path (Read-Host 'Full path to verified PKCS12 outside repository')).Path
if ($store.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Store must be outside repository' }
$password = Read-Host 'PKCS12 password (same for store and key)' -AsSecureString
if (!$password.Length) { throw 'Password required' }
$file = [IO.File]::Open($dest, 'CreateNew', 'Write', 'None')
$file.Dispose()
$acl = Get-Acl -LiteralPath $dest
$acl.SetAccessRuleProtection($true,$false)
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user,'FullControl','Allow'))
Set-Acl -LiteralPath $dest -AclObject $acl
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($password)
try {
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
    if ($plain -match '[\r\n]') { throw 'Use a single-line password' }
    [IO.File]::WriteAllLines($dest,@(
        "${prefix}_KEYSTORE_PATH=$store", "${prefix}_KEYSTORE_TYPE=PKCS12",
        "${prefix}_KEY_ALIAS=$aliasName", "${prefix}_KEYSTORE_PASSWORD=$plain",
        "${prefix}_KEY_PASSWORD=$plain"
    ),[Text.UTF8Encoding]::new($false))
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
    Remove-Variable plain -ErrorAction SilentlyContinue
    $password.Dispose()
}
