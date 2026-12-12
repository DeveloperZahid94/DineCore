import { ApplicationConfig, inject, provideAppInitializer, provideBrowserGlobalErrorListeners } from '@angular/core';
import { provideHttpClient, withFetch, withInterceptors } from '@angular/common/http';
import { provideRouter, withComponentInputBinding } from '@angular/router';
import { appRoutes } from './app.routes';
import { PlatformAuth, platformInterceptor } from './platform-auth';

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideHttpClient(withFetch(), withInterceptors([platformInterceptor])),
    provideRouter(appRoutes, withComponentInputBinding()),
    provideAppInitializer(() => inject(PlatformAuth).init()),
  ],
};
