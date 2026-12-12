import { HttpErrorResponse } from '@angular/common/http';
import { errorCode, errorMessage, fieldErrors } from './errors';
import { mediaUrl } from './config';

const apiError = (status: number, error: unknown) => new HttpErrorResponse({ status, error });

describe('error helpers', () => {
  it('uses the API message when present', () => {
    expect(errorMessage(apiError(409, { error: { code: 'version_conflict', message: 'Changed by someone else' } }))).toBe(
      'Changed by someone else',
    );
    expect(errorCode(apiError(409, { error: { code: 'version_conflict', message: 'x' } }))).toBe('version_conflict');
  });

  it('explains network failures', () => {
    expect(errorMessage(apiError(0, null))).toMatch(/offline/i);
  });

  it('falls back for unknown errors', () => {
    expect(errorMessage(new Error('boom'), 'Fallback')).toBe('Fallback');
  });

  it('maps validation details to fields', () => {
    const err = apiError(400, { error: { code: 'validation_failed', message: 'x', details: [{ path: 'email', message: 'Invalid' }] } });
    expect(fieldErrors(err)).toEqual({ email: 'Invalid' });
  });
});

describe('mediaUrl', () => {
  it('prefixes API-relative media and leaves absolute URLs alone', () => {
    expect(mediaUrl('https://api.x', '/media/t/a.webp')).toBe('https://api.x/media/t/a.webp');
    expect(mediaUrl('https://api.x', 'https://cdn.y/a.jpg')).toBe('https://cdn.y/a.jpg');
    expect(mediaUrl('https://api.x', null)).toBeNull();
  });
});
