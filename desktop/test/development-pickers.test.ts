import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { chooseAgentFilePaths, chooseAgentFolderPath, chooseProjectFolderPath, grantAgentFiles } from '../src/main/development-pickers.ts';
import { tempDir } from './helpers.ts';

const chosen = (...filePaths: string[]) => async () => ({ canceled: false, filePaths });
const refuse = async (): Promise<string> => { throw new Error('nothing may be granted'); };
const folderPickers = [chooseProjectFolderPath, chooseAgentFolderPath];

describe('Development pickers', () => {
  it('grants the project folder to the core and returns only the grant token and the path to show', async () => {
    const t = tempDir('development-pickers');
    try {
      const granted: string[][] = [];
      const result = await chooseProjectFolderPath(async (options) => {
        assert.deepEqual(options.properties, ['openDirectory']);
        assert.equal(options.title, 'Choose the project’s folder');
        assert.equal(options.buttonLabel, 'Choose folder');
        return { canceled: false, filePaths: [t.dir] };
      }, async (path, purpose) => { granted.push([path, purpose]); return 'ft_project'; });
      assert.deepEqual(result, { token: 'ft_project', display: t.dir });
      assert.deepEqual(granted, [[t.dir, 'project-folder']]);
    } finally { t.remove(); }
  });

  it('grants a folder for the agent under its own purpose', async () => {
    const t = tempDir('development-pickers');
    try {
      const granted: string[][] = [];
      const result = await chooseAgentFolderPath(async (options) => {
        assert.deepEqual(options.properties, ['openDirectory']);
        assert.equal(options.title, 'Choose a folder for the agent');
        assert.equal(options.buttonLabel, 'Choose folder');
        return { canceled: false, filePaths: [t.dir] };
      }, async (path, purpose) => { granted.push([path, purpose]); return 'ft_folder'; });
      assert.deepEqual(result, { token: 'ft_folder', display: t.dir });
      assert.deepEqual(granted, [[t.dir, 'agent-folder']]);
    } finally { t.remove(); }
  });

  it('grants each file chosen for the agent, in the order chosen, up to 10 at a time', async () => {
    const t = tempDir('development-pickers');
    try {
      const files = Array.from({ length: 10 }, (_, i) => join(t.dir, `notes-${i}.md`));
      for (const file of files) writeFileSync(file, 'not read: the picker must not open it');
      const granted: string[][] = [];
      const result = await chooseAgentFilePaths(async (options) => {
        assert.deepEqual(options.properties, ['openFile', 'multiSelections']);
        assert.equal(options.title, 'Choose files for the agent');
        return { canceled: false, filePaths: files };
      }, async (path, purpose) => { granted.push([path, purpose]); return `ft_${granted.length}`; });
      assert.deepEqual(result, files.map((display, i) => ({ token: `ft_${i + 1}`, display })));
      assert.deepEqual(granted, files.map((file) => [file, 'agent-file']));
    } finally { t.remove(); }
  });

  it('grants nothing when the person cancels or chose nothing', async () => {
    for (const choose of [...folderPickers, chooseAgentFilePaths]) {
      assert.equal(await choose(async () => ({ canceled: true, filePaths: ['/not/selected'] }), refuse), null);
      assert.equal(await choose(chosen(), refuse), null);
    }
  });

  it('rejects malformed pasted selections before granting any of their files', async () => {
    const t = tempDir('development-pickers');
    try {
      const file = join(t.dir, 'notes.md');
      writeFileSync(file, 'notes');
      for (const paths of [undefined, file, { paths: [file] }, []]) {
        await assert.rejects(grantAgentFiles(paths, refuse), /Choose one or more files/);
      }
      for (const invalid of [null, { path: file }, [file], 'file:///notes.md', '', t.dir]) {
        await assert.rejects(grantAgentFiles([file, invalid], refuse), /Choose existing files/);
      }
      await assert.rejects(grantAgentFiles(Array(11).fill(file), refuse), /at most 10 files/);
    } finally { t.remove(); }
  });

  it('refuses a folder that is relative, too long, missing or a file, before granting', async () => {
    const t = tempDir('development-pickers');
    try {
      const file = join(t.dir, 'notes.md');
      writeFileSync(file, 'notes');
      // Existing folders: a relative path, and one spelled out past 2000 characters.
      const long = t.dir + '/.'.repeat(1000);
      for (const choose of folderPickers) {
        for (const path of ['.', long, join(t.dir, 'missing'), file]) {
          await assert.rejects(choose(chosen(path), refuse), /Choose an existing folder/);
        }
      }
    } finally { t.remove(); }
  });

  it('refuses a file that is relative, too long, missing or a folder, before granting', async () => {
    const t = tempDir('development-pickers');
    try {
      const file = join(t.dir, 'notes.md');
      writeFileSync(file, 'notes');
      for (const path of [relative(process.cwd(), file), t.dir + '/.'.repeat(1000) + '/notes.md', join(t.dir, 'missing'), t.dir]) {
        await assert.rejects(chooseAgentFilePaths(chosen(path), refuse), /Choose existing files/);
      }
    } finally { t.remove(); }
  });

  it('refuses names with control characters and links to files', { skip: process.platform === 'win32' }, async () => {
    const t = tempDir('development-pickers');
    try {
      const folder = join(t.dir, 'line\nbreak');
      mkdirSync(folder);
      const file = join(t.dir, 'bell\u0007.md');
      writeFileSync(file, 'notes');
      const target = join(t.dir, 'notes.md');
      writeFileSync(target, 'notes');
      const link = join(t.dir, 'link.md');
      symlinkSync(target, link);
      for (const choose of folderPickers) await assert.rejects(choose(chosen(folder), refuse), /Choose an existing folder/);
      for (const path of [file, link]) await assert.rejects(chooseAgentFilePaths(chosen(path), refuse), /Choose existing files/);
    } finally { t.remove(); }
  });

  it('refuses the whole pick when there are more than 10 files or one is wrong, granting none of them', async () => {
    const t = tempDir('development-pickers');
    try {
      const files = Array.from({ length: 11 }, (_, i) => join(t.dir, `notes-${i}.md`));
      for (const file of files) writeFileSync(file, 'notes');
      await assert.rejects(chooseAgentFilePaths(chosen(...files), refuse), /at most 10 files/);
      await assert.rejects(chooseAgentFilePaths(chosen(files[0]!, t.dir), refuse), /Choose existing files/);
      await assert.rejects(chooseAgentFilePaths(chosen(files[0]!, join(t.dir, 'missing')), refuse), /Choose existing files/);
    } finally { t.remove(); }
  });

  it('reports a refused grant instead of returning a path the core does not know', async () => {
    const t = tempDir('development-pickers');
    try {
      const file = join(t.dir, 'notes.md');
      writeFileSync(file, 'notes');
      const refused = async (): Promise<string> => { throw new Error('The core answered HTTP 422'); };
      for (const choose of folderPickers) await assert.rejects(choose(chosen(t.dir), refused), /HTTP 422/);
      await assert.rejects(chooseAgentFilePaths(chosen(file), refused), /HTTP 422/);
    } finally { t.remove(); }
  });
});
