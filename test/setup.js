// Imported first by every test file: points the app at a throwaway data folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SMS_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sms-test-'));
