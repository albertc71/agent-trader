import { closeSync, constants, fstatSync, openSync } from 'node:fs';
import { dirname } from 'node:path';

export function checkPrivateParent(path: string) {
  const user = process.getuid?.();
  const parent = dirname(path);
  const chain = [parent];
  while (dirname(chain[chain.length - 1]) !== chain[chain.length - 1]) chain.push(dirname(chain[chain.length - 1]));
  for (const current of chain.reverse()) {
    const directory = openSync(current, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const { mode, uid } = fstatSync(directory);
      if (current === parent ? uid !== user || (mode & 0o077) !== 0 :
        (uid !== user && uid !== 0) || ((mode & 0o022) !== 0 && (mode & 0o1000) === 0)) throw new Error('Directory chain is not private');
    } finally { closeSync(directory); }
  }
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
    $chain = [Collections.Generic.List[IO.DirectoryInfo]]::new()
    $directory = $parent
    while ($null -ne $directory) { $chain.Add($directory); $directory = $directory.Parent }
    $chain.Reverse()
    $owners = @($sid, 'S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
    $danger = [Security.AccessControl.FileSystemRights]::Delete -bor [Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor [Security.AccessControl.FileSystemRights]::ChangePermissions -bor [Security.AccessControl.FileSystemRights]::TakeOwnership
    foreach ($directory in $chain) {
      if (($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse' }
      $acl = $directory.GetAccessControl()
      if ($acl.GetOwner($sidType).Value -notin $owners) { throw 'owner' }
      foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
        if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $owners -and
            ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -eq 0 -and
            ($rule.FileSystemRights -band $danger) -ne 0) { throw 'ancestor acl' }
      }
    }
    AssertPrivate ($parent.GetAccessControl())
  }
  $file = [IO.File]::Open($env:AGENT_TRADER_PROBE_OUTPUT, 'CreateNew', 'ReadWrite', 'None')
  try {
    AssertPrivate ($file.GetAccessControl())
`;

export const windowsCheckedClose = `
  } finally { $file.Dispose() }
`;
