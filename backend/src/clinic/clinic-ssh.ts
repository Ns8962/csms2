import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Client } from 'ssh2';
import type { EnvironmentVariables } from '../config/env.validation.js';

const READY_TIMEOUT_MS = 10_000;
const KEEPALIVE_MS = 15_000;
const logger = new Logger('ClinicSsh');

/** True when the clinic SSH login (and the MySQL account that goes with it) is filled in. */
export function clinicLoginConfigured(config: ConfigService<EnvironmentVariables, true>): boolean {
  return Boolean(
    config.get('CLINIC_SSH_USER', { infer: true }) &&
      config.get('CLINIC_SSH_PASSWORD', { infer: true }) &&
      config.get('CLINIC_MYSQL_USER', { infer: true }),
  );
}

/**
 * Opens an SSH connection to a clinic server with the shared clinic login and resolves when it is ready.
 *
 * The clinic servers are reached over the private VPN and their SSH host keys are not pinned (there are hundreds and they
 * are not recorded anywhere), so the host key is accepted as presented.
 *
 * An `error` event on an SSH client that has no listener throws and ends the whole process, so a permanent listener stays
 * on the connection after it is ready: a drop in the middle of a long transfer must fail that transfer only.
 * `keepAlive` sends a packet now and then so a connection that is busy for hours is not dropped by the network in between.
 */
export function openClinicSsh(
  config: ConfigService<EnvironmentVariables, true>,
  ip: string,
  options: { keepAlive?: boolean } = {},
): Promise<Client> {
  const username = config.get('CLINIC_SSH_USER', { infer: true });
  const password = config.get('CLINIC_SSH_PASSWORD', { infer: true });
  return new Promise((resolve, reject) => {
    const ssh = new Client();
    let ready = false;
    ssh.on('ready', () => {
      ready = true;
      resolve(ssh);
    });
    ssh.on('error', (err) => {
      if (ready) logger.warn(`SSH to clinic ${ip} failed after it was open: ${err.message}`);
      else reject(err);
    });
    // Some clinic servers ask for the password through keyboard-interactive instead of plain password auth.
    ssh.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => finish(prompts.map(() => password ?? '')));
    ssh.connect({
      host: ip,
      port: 22,
      username,
      password,
      tryKeyboard: true,
      readyTimeout: READY_TIMEOUT_MS,
      ...(options.keepAlive ? { keepaliveInterval: KEEPALIVE_MS, keepaliveCountMax: 6 } : {}),
      hostVerifier: () => true,
    });
  });
}
