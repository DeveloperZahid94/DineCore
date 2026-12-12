import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { API_URL } from '@dinecore/web-core';
import { PlatformAuth } from './platform-auth';

describe('PlatformAuth', () => {
  let auth: PlatformAuth;
  let http: HttpTestingController;
  const REFRESH = 'http://api.test/api/v1/platform/auth/refresh';
  const session = { accessToken: 'tok', expiresIn: 600, admin: { id: '1', email: 'ops@x.test', fullName: 'Ops' } };

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([]), { provide: API_URL, useValue: 'http://api.test' }],
    });
    auth = TestBed.inject(PlatformAuth);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('restores a session from the refresh cookie (with CSRF header)', async () => {
    const done = auth.refresh();
    const req = http.expectOne(REFRESH);
    expect(req.request.withCredentials).toBe(true);
    expect(req.request.headers.get('X-Dinecore-Client')).toBe('1');
    req.flush(session);
    expect(await done).toBe(true);
    expect(auth.admin()?.email).toBe('ops@x.test');
    expect(auth.token).toBe('tok');
  });

  it('de-duplicates concurrent refreshes (one rotation only)', async () => {
    const a = auth.refresh();
    const b = auth.refresh();
    http.expectOne(REFRESH).flush(session);
    expect(await a).toBe(true);
    expect(await b).toBe(true);
  });

  it('clears the session when refresh is rejected', async () => {
    const done = auth.refresh();
    http.expectOne(REFRESH).flush({ error: { code: 'unauthorized' } }, { status: 401, statusText: 'Unauthorized' });
    expect(await done).toBe(false);
    expect(auth.admin()).toBeNull();
    expect(auth.token).toBeNull();
  });
});
