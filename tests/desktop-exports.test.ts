import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks';
import { downloadText } from '../src/workspace/ui';

test('desktop template and tax JSON downloads use the native save dialog, preserve bytes and surface cancellation or disk errors', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { crypto: globalThis.crypto } });
  const calls: { command: string; payload: unknown }[] = [];
  let selectedPath: string | null = 'C:\\Users\\Test\\Downloads\\chosen-file.json';
  let diskError = false;
  mockIPC((command, payload) => {
    calls.push({ command, payload });
    if (command === 'plugin:dialog|save') return selectedPath;
    if (command === 'platform_write_export') {
      if (diskError) throw new Error('测试磁盘不可写');
      return;
    }
    throw new Error(`Unexpected native command: ${command}`);
  });
  try {
    for (const [name, content, mime] of [
      ['流水导入模板.csv', '\uFEFF日期,类型,金额\r\n', 'text/csv;charset=utf-8'],
      ['OpsDeck-review.json', '{"period":"2026-11","说明":"待复核"}', 'application/json;charset=utf-8'],
      ['OpsDeck-接入诊断.json', '{"ready":false}', 'application/json;charset=utf-8'],
    ]) {
      calls.length = 0;
      await downloadText(name, content, mime);
      assert.deepEqual(calls.map(call => call.command), ['plugin:dialog|save', 'platform_write_export']);
      assert.deepEqual(calls[0].payload, { options: { defaultPath: name } });
      assert.deepEqual(calls[1].payload, { path: selectedPath, bytes: [...new TextEncoder().encode(content)] });
    }
    selectedPath = null; calls.length = 0;
    await assert.rejects(() => downloadText('cancelled.json', '{}'), /取消保存/);
    assert.deepEqual(calls.map(call => call.command), ['plugin:dialog|save']);
    selectedPath = 'C:\\read-only\\file.json'; diskError = true;
    await assert.rejects(() => downloadText('error.json', '{}'), /磁盘不可写/);
  } finally {
    clearMocks();
    if (descriptor) Object.defineProperty(globalThis, 'window', descriptor);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
