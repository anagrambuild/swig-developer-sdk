import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  appOriginSchema,
  defaultAppOrigin,
  readProjectSettings,
} from '../server/project';

test('project settings retain the exact policy, all five roles and the chosen port across reads', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'swig-workshop-'));
  const settings = {
    projectId: 'project',
    policyId: 'scout',
    walletTemplateId: 'my-policy',
    roleTemplateIds: ['manager', 'owner', 'scout', 'sage', 'spark'],
    programId: 'program',
    appOrigin: 'http://localhost:4295',
  };
  try {
    assert.equal(await readProjectSettings(directory), null);
    await writeFile(join(directory, 'project.json'), JSON.stringify(settings));
    assert.deepEqual(await readProjectSettings(directory), settings);
    const { appOrigin, roleTemplateIds, ...legacy } = settings;
    await writeFile(join(directory, 'project.json'), JSON.stringify(legacy));
    assert.deepEqual(await readProjectSettings(directory), {
      ...legacy,
      appOrigin: defaultAppOrigin,
    });
    await writeFile(
      join(directory, 'project.json'),
      JSON.stringify({ ...settings, roleTemplateIds: ['scout'] }),
    );
    await assert.rejects(readProjectSettings(directory));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('workshop origins retain explicit ports and reject nonlocal or malformed addresses', () => {
  assert.equal(
    appOriginSchema.parse('http://127.0.0.1:4295/'),
    'http://127.0.0.1:4295',
  );
  assert.equal(
    appOriginSchema.parse('http://localhost:4296'),
    'http://localhost:4296',
  );
  for (const origin of [
    'http://0.0.0.0:4295',
    'https://example.com',
    'http://127.0.0.1:0',
    'http://127.0.0.1:70000',
    'http://127.0.0.1:4295/admin',
    'http://user@127.0.0.1:4295',
    'http://127.0.0.1:4295?port=4175',
  ])
    assert.equal(appOriginSchema.safeParse(origin).success, false, origin);
});
