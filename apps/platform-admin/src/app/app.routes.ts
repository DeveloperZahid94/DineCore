import { Route } from '@angular/router';
import { platformGuard } from './platform-auth';

export const appRoutes: Route[] = [
  { path: 'login', title: 'Sign in · DineCore Platform', loadComponent: () => import('./login.page').then((m) => m.LoginPage) },
  {
    path: '',
    canActivate: [platformGuard],
    loadComponent: () => import('./console.page').then((m) => m.ConsolePage),
    title: 'DineCore Platform',
  },
  {
    path: 'change-password',
    canActivate: [platformGuard],
    loadComponent: () => import('./change-password.page').then((m) => m.ChangePasswordPage),
    title: 'Change password · DineCore Platform',
  },
  { path: '**', redirectTo: '' },
];
