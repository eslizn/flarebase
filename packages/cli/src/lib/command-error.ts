export interface CommandFailureDetails {
  message: string;
  stderr?: string;
  stdout?: string;
}

export function extractCommandFailureDetails(error: unknown): CommandFailureDetails {
  if (!(error instanceof Error)) {
    return { message: 'Command failed for an unknown reason.' };
  }

  const execError = error as Error & {
    stderr?: string | Buffer;
    stdout?: string | Buffer;
  };
  const stderr = typeof execError.stderr === 'string'
    ? execError.stderr.trim()
    : Buffer.isBuffer(execError.stderr)
      ? execError.stderr.toString('utf-8').trim()
      : undefined;
  const stdout = typeof execError.stdout === 'string'
    ? execError.stdout.trim()
    : Buffer.isBuffer(execError.stdout)
      ? execError.stdout.toString('utf-8').trim()
      : undefined;

  return {
    message: stderr || stdout || error.message,
    ...(stderr ? { stderr } : {}),
    ...(stdout ? { stdout } : {}),
  };
}

export function extractCommandFailure(error: unknown): string {
  return extractCommandFailureDetails(error).message;
}
