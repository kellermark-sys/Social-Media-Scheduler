// Facebook Login only accepts https:// redirect URLs, so the app also serves HTTPS on
// localhost using a self-signed certificate it creates the first time it runs.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { encrypt, decrypt, isEncrypted } from './secrets.js';

const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'Stop'
$c = New-SelfSignedCertificate -DnsName 'localhost' -CertStoreLocation 'Cert:\\CurrentUser\\My' \`
  -NotAfter (Get-Date).AddYears(5) -KeyExportPolicy Exportable -KeyAlgorithm RSA -KeyLength 2048 \`
  -FriendlyName 'Social Media Scheduler (localhost)' -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.1')
try {
  $p = ConvertTo-SecureString -String $env:SMS_PFX_PASS -Force -AsPlainText
  Export-PfxCertificate -Cert $c -FilePath $env:SMS_PFX_PATH -Password $p -CryptoAlgorithmOption AES256_SHA256 | Out-Null
  Export-Certificate -Cert $c -FilePath $env:SMS_CER_PATH | Out-Null
} finally {
  # The certificate only needs to live in the files above, not in your certificate store.
  Remove-Item ('Cert:\\CurrentUser\\My\\' + $c.Thumbprint)
}
`;

export function certPaths(dataDir) {
  return {
    pfx: path.join(dataDir, 'localhost.pfx'),
    pass: path.join(dataDir, 'localhost.pass'),
    cer: path.join(dataDir, 'localhost.cer'),
    key: path.join(dataDir, 'localhost-key.pem'),
    cert: path.join(dataDir, 'localhost-cert.pem'),
  };
}

/** Returns options for https.createServer, creating the certificate if needed, or null if impossible. */
export function ensureCert(dataDir, log = () => {}) {
  const p = certPaths(dataDir);
  if (fs.existsSync(p.pfx) && fs.existsSync(p.pass)) {
    try {
      const stored = fs.readFileSync(p.pass, 'utf8');
      // Older installs saved the password in plain text; encrypt it in place.
      if (!isEncrypted(stored)) fs.writeFileSync(p.pass, encrypt(stored));
      return { pfx: fs.readFileSync(p.pfx), passphrase: decrypt(stored) };
    } catch {
      // Can't read the password (e.g. data folder from another PC): make a fresh certificate.
      for (const f of [p.pfx, p.pass, p.cer]) fs.rmSync(f, { force: true });
    }
  }
  if (fs.existsSync(p.key) && fs.existsSync(p.cert)) return { key: fs.readFileSync(p.key), cert: fs.readFileSync(p.cert) };

  try {
    if (process.platform === 'win32') {
      const pass = crypto.randomBytes(24).toString('hex');
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_SCRIPT], {
        env: { ...process.env, SMS_PFX_PASS: pass, SMS_PFX_PATH: p.pfx, SMS_CER_PATH: p.cer },
        stdio: ['ignore', 'ignore', 'pipe'],
        timeout: 60_000,
      });
      fs.writeFileSync(p.pass, encrypt(pass));
      log('info', 'Created a localhost HTTPS certificate');
      return { pfx: fs.readFileSync(p.pfx), passphrase: pass };
    }
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', p.key, '-out', p.cert,
      '-days', '1825', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore', timeout: 60_000 });
    log('info', 'Created a localhost HTTPS certificate');
    return { key: fs.readFileSync(p.key), cert: fs.readFileSync(p.cert) };
  } catch (e) {
    log('error', `Could not create an HTTPS certificate, so Facebook login won't work (paste a token instead): ${String(e.stderr || e.message).trim()}`);
    return null;
  }
}
