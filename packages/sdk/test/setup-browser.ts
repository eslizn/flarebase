import { Storage } from 'happy-dom';
import { vi } from 'vitest';

// Vitest 3 preserves Node's Web Storage globals instead of exposing happy-dom's
// storage. Use browser storage scoped to each test file, without a shared disk file.
vi.stubGlobal('localStorage', new Storage());
vi.stubGlobal('sessionStorage', new Storage());
