import { ApplicationConfig, inject, provideAppInitializer, provideBrowserGlobalErrorListeners } from '@angular/core';
import { provideHttpClient, withFetch, withInterceptors } from '@angular/common/http';
import { provideRouter, withComponentInputBinding, withInMemoryScrolling, withViewTransitions } from '@angular/router';
import { AuthStore, authInterceptor, serviceStatusInterceptor } from '@dinecore/web-core';
import { SHEET_CLOSE_ON_BACKDROP } from '@dinecore/ui';
import { appRoutes } from './app.routes';

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideHttpClient(withFetch(), withInterceptors([serviceStatusInterceptor, authInterceptor])),
    provideRouter(appRoutes, withComponentInputBinding(), withViewTransitions(), withInMemoryScrolling({ scrollPositionRestoration: 'top' })),
    // Restore the session from the refresh cookie before routing.
    provideAppInitializer(() => inject(AuthStore).init()),
    // Staff pop-ups (forms, bills, payments) close only with their Close / Cancel buttons, never by a tap outside.
    { provide: SHEET_CLOSE_ON_BACKDROP, useValue: false },
  ],
};
