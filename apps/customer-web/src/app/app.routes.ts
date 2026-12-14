import { Route } from '@angular/router';

export const appRoutes: Route[] = [
  { path: '', loadComponent: () => import('./features/entry/home.page').then((m) => m.HomePage), title: 'DineCore' },
  { path: 't/:token', loadComponent: () => import('./features/entry/qr.page').then((m) => m.QrPage), title: 'Opening your table…' },
  { path: 'menu', loadComponent: () => import('./features/menu/menu.page').then((m) => m.MenuPage), data: { mode: 'live' }, title: 'Menu' },
  { path: 'preview', loadComponent: () => import('./features/entry/device.page').then((m) => m.DevicePage), title: 'Live demo · DineCore' },
  { path: 'demo', loadComponent: () => import('./features/menu/menu.page').then((m) => m.MenuPage), data: { mode: 'demo' }, title: 'Demo menu · DineCore' },
  { path: 'wa/stop/:token', loadComponent: () => import('./features/whatsapp/stop.page').then((m) => m.WhatsAppStopPage), title: 'WhatsApp messages' },
  { path: '**', redirectTo: '' },
];
