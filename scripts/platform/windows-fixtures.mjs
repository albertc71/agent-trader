import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const size = 512 * 1024 ** 2;
const diskNumber = n => Number.isSafeInteger(n) && n >= 0;

// Never select a disk just because it is blank, or just because its number is new.
export function fixtureDisk(before, matches) {
  assert(Array.isArray(before) && before.length && before.every(diskNumber), 'fixture-disk');
  assert(Array.isArray(matches) && matches.length === 1, 'fixture-disk');
  const [disk] = matches;
  assert(disk && diskNumber(disk.number) && !before.includes(disk.number) && disk.serialMatches === true &&
    disk.size === size && disk.style === 'RAW' && disk.partitions === 0 && disk.boot === false && disk.system === false, 'fixture-disk');
  return disk.number;
}

// Only the guest sees a filesystem. QEMU keeps the anonymous backing file until the VM stops;
// no host folder or pre-existing contents are exposed, even if setup or the worker fails.
export async function windowsFixtures(qmp, qga, user) {
  const stat = fs.statfsSync('/dev/shm');
  assert(stat.type === 0x01021994 && stat.bavail * stat.bsize >= size, 'fixture-storage');
  const dir = fs.mkdtempSync('/dev/shm/platform-');
  const filename = path.join(dir, 'fixtures');
  try {
    fs.writeFileSync(filename, '', { flag: 'wx', mode: 0o600 });
    fs.truncateSync(filename, size);
    await qmp.execute('blockdev-add', { driver: 'raw', 'node-name': 'fixtures', file: { driver: 'file', filename } });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }

  const before = await qga.powershell('ConvertTo-Json -Compress -InputObject @((Get-Disk).Number)');
  assert.equal(before.code, 0, 'fixture-disk');
  const serial = randomBytes(8).toString('hex');
  await qmp.execute('device_add', { driver: 'scsi-hd', drive: 'fixtures', serial, rotation_rate: 1, 'write-cache': 'off' });
  const found = await qga.powershell(`
    $end = (Get-Date).AddSeconds(30)
    do {
      $matchesBySerial = @(Get-Disk | Where-Object { $_.SerialNumber -ceq '${serial}' })
      if ($matchesBySerial.Count) { break }
      Start-Sleep -Milliseconds 500
    } while ((Get-Date) -lt $end)
    ConvertTo-Json -Compress -InputObject @($matchesBySerial | ForEach-Object {
      [pscustomobject]@{ number = $_.Number; serialMatches = ($_.SerialNumber -ceq '${serial}'); size = $_.Size
        style = [string]$_.PartitionStyle; partitions = $_.NumberOfPartitions; boot = $_.IsBoot; system = $_.IsSystem }
    })`);
  assert.equal(found.code, 0, 'fixture-disk');
  const number = fixtureDisk(JSON.parse(before.out), JSON.parse(found.out));

  // Recheck the identity on the very object passed to Initialize-Disk. Only that new partition
  // may be formatted. The standard user creates the fixture directory, so private files inherit
  // access only for that user, SYSTEM and administrators, as in the user's own profile.
  const made = await qga.powershell(String.raw`
    $disk = Get-Disk -Number ${number}
    if ($disk.SerialNumber -cne '${serial}' -or $disk.Size -ne ${size} -or $disk.PartitionStyle -ne 'RAW' -or
        $disk.NumberOfPartitions -ne 0 -or $disk.IsBoot -ne $false -or $disk.IsSystem -ne $false) { throw 'disk changed' }
    $part = $disk | Initialize-Disk -PartitionStyle MBR -PassThru | New-Partition -UseMaximumSize -AssignDriveLetter
    if ($part.DiskNumber -ne ${number} -or $part.DriveLetter -cnotmatch '^[D-Z]$') { throw 'partition' }
    $volume = $part | Format-Volume -FileSystem NTFS -NewFileSystemLabel 'Fixtures' -Confirm:$false
    if ($volume.FileSystem -ne 'NTFS' -or $part.DriveLetter -ne $volume.DriveLetter) { throw 'volume' }
    $root = $volume.DriveLetter + ':\'
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-18'))
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($id in @((Get-LocalUser -Name '${user}').SID.Value, 'S-1-5-18', 'S-1-5-32-544')) {
      $principal = [Security.Principal.SecurityIdentifier]::new($id)
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($principal, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
    }
    [IO.Directory]::SetAccessControl($root, $acl)
    $root + 'Fixtures'`, 120_000);
  assert(made.code === 0 && /^[D-Z]:\\Fixtures$/.test(made.out.trim()), 'fixture-volume');
  return made.out.trim();
}
