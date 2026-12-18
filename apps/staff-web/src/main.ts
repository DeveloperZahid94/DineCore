import { bootstrapApplication } from '@angular/platform-browser';
import { applyStoredLook, applyStoredTheme } from '@dinecore/ui';
import { appConfig } from './app/app.config';
import { App } from './app/app';

applyStoredLook();
applyStoredTheme();
bootstrapApplication(App, appConfig).catch((err) => console.error(err));
