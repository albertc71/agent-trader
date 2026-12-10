import { closeSync, constants, fstatSync, openSync } from 'node:fs';
import { dirname } from 'node:path';

export function checkPrivateParent(path: string) {
  const directory = openSync(dirname(path), constants.O_RDONLY);
  try {
    const { mode, uid } = fstatSync(directory);
    if ((mode & 0o077) !== 0 || uid !== process.getuid?.()) throw new Error('Parent directory is not private');
  } finally { closeSync(directory); }
}

// The checked file remains exclusively open for the entire write.
export const windowsCheckedOpen = `
  $ErrorActionPreference = 'Stop'
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $sidType = [Security.Principal.SecurityIdentifier]
  $allowed = @($sid, 'S-1-5-18', 'S-1-5-32-544')
  function AssertPrivate($acl) {
    if ($acl.GetOwner($sidType).Value -ne $sid) { throw 'owner' }
    foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
      if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $allowed) { throw 'acl' }
    }
  }
  if ($env:AGENT_TRADER_PROBE_PRIVATE_PARENT -eq '1') {
    $parent = [IO.DirectoryInfo]::new([IO.Path]::GetDirectoryName($env:AGENT_TRADER_PROBE_OUTPUT))
    if (($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse' }
    AssertPrivate ($parent.GetAccessControl())
  }
  $file = [IO.File]::Open($env:AGENT_TRADER_PROBE_OUTPUT, 'CreateNew', 'ReadWrite', 'None')
  try {
    AssertPrivate ($file.GetAccessControl())
`;

export const windowsCheckedClose = `
  } finally { $file.Dispose() }
`;
