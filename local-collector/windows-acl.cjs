'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {plainPath, requireThat} = require('./format.cjs');

const stateName = 'NBA-52D71-synthetic-only';
const genuineStateName = 'NBA-52D73-genuine-disabled';
const releaseTrustName = 'NBA-52D75G1-release-trust';
// Fixed Windows filesystem operation. The path travels in a private stdin
// pipe, never as interpolated PowerShell code. This does not handle DPAPI.
const ACL_COMMAND = String.raw`
$ErrorActionPreference = 'Stop'
try {
    $lines = [Console]::In.ReadToEnd().Split([char]10)
    if ($lines.Length -ne 2 -or $lines[0] -notin @('Create','Verify','VerifyTree')) { throw 'input' }
    $target = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($lines[1]))
    if ($target -notmatch '^[a-zA-Z]:\\' -or [IO.Path]::GetFileName($target) -cnotin @('NBA-52D71-synthetic-only','NBA-52D73-genuine-disabled','NBA-52D75G1-release-trust')) { throw 'path' }
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($target))
    if ($drive.DriveFormat -ne 'NTFS' -or $drive.DriveType -ne [IO.DriveType]::Fixed) { throw 'volume' }
    $owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $allowed = @($owner.Value,'S-1-5-18','S-1-5-32-544')
    $folder = Get-Item -LiteralPath $target -Force
    if (-not $folder.PSIsContainer -or ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'directory' }
    $items = if ($lines[0] -eq 'VerifyTree') { @(Get-ChildItem -LiteralPath $target -Force -Recurse) } else { @(Get-ChildItem -LiteralPath $target -Force) }
    if ($items.Count -gt 1024) { throw 'limit' }
    if ($lines[0] -eq 'Create') {
        if ($items.Count -ne 0) { throw 'not empty' }
        $acl = Get-Acl -LiteralPath $target
        if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $owner.Value) { throw 'owner' }
        $acl.SetAccessRuleProtection($true,$false)
        foreach ($old in @($acl.GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier]))) {
            $acl.PurgeAccessRules($old.IdentityReference)
        }
        foreach ($sid in $allowed) {
            $identity = [Security.Principal.SecurityIdentifier]::new($sid)
            $rule = [Security.AccessControl.FileSystemAccessRule]::new($identity,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
            $acl.AddAccessRule($rule)
        }
        $folder.SetAccessControl($acl)
    }
    foreach ($item in (@($folder) + $items)) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'reparse' }
        $acl = Get-Acl -LiteralPath $item.FullName
        if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $owner.Value) { throw 'owner' }
        if ($item.FullName -eq $folder.FullName -and -not $acl.AreAccessRulesProtected) { throw 'inheritance' }
        $aces = @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
        $ownerFull = $false
        foreach ($ace in $aces) {
            if ($ace.AccessControlType -ne 'Allow' -or $ace.IdentityReference.Value -notin $allowed) { throw 'access' }
            if ($ace.IdentityReference.Value -eq $owner.Value -and
                ($ace.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq [Security.AccessControl.FileSystemRights]::FullControl) {
                if ($item.FullName -ne $folder.FullName -or ((($ace.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ContainerInherit) -ne 0) -and (($ace.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ObjectInherit) -ne 0))) {
                    $ownerFull = $true
                }
            }
        }
        if (-not $ownerFull) { throw 'effective access' }
    }
    [Console]::Out.Write('PRIVATE_NTFS_STATE')
} catch {
    [Console]::Error.Write('PRIVATE_NTFS_STATE_UNAVAILABLE')
    exit 1
}
`;

function aclInvocation(verb, location) {
  const root = process.env.SystemRoot || 'C:\\Windows';
  const target = plainPath(location, true);
  requireThat(process.platform === 'win32' && /^[a-z]:\\/i.test(root) &&
    /^[a-z]:\\/i.test(target) && [stateName,genuineStateName,releaseTrustName].includes(path.basename(target)) &&
    ['Create', 'Verify', 'VerifyTree'].includes(verb), 'INVALID_PRIVATE_STATE_PATH');
  const exe = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return [exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ACL_COMMAND], {
    input: verb + '\n' + Buffer.from(target).toString('base64'), encoding: 'utf8',
    shell: false, windowsHide: true, timeout: 5000, maxBuffer: 2048,
    env: {SystemRoot: root, WINDIR: root}
  }];
}

function privateFolder(verb, location, execute = spawnSync) {
  requireThat([stateName,genuineStateName,releaseTrustName].includes(path.basename(path.resolve(location))), 'INVALID_PRIVATE_STATE_PATH');
  if (verb === 'Create') {
    plainPath(path.dirname(location), true);
    fs.mkdirSync(location, {mode: 0o700});
  }
  const result = execute(...aclInvocation(verb, location));
  requireThat(result.status === 0 && result.stdout === 'PRIVATE_NTFS_STATE' && result.stderr === '',
    'PRIVATE_NTFS_STATE_UNAVAILABLE');
}

module.exports = {aclInvocation, privateFolder, stateName, genuineStateName};
