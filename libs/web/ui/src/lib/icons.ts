import {
  Activity, ArrowRight, ArrowUpRight, Banknote, Bell, BellOff, BookOpen, Box, Building2, CalendarDays, Check, CheckCheck,
  ChefHat, ChevronDown, ChevronRight, CircleAlert, Clock, Command, Copy, CreditCard, Download, Expand, ExternalLink,
  Flame, GlassWater, HandPlatter, History, Info, LayoutDashboard, LayoutGrid, Leaf, LogOut, Menu, Minus, Moon, Package,
  PanelLeft, Pencil, Plus, Printer, QrCode, Receipt, RefreshCw, RotateCcw, Search, Settings, ShieldCheck, ShoppingBag,
  Sparkles, Star, Store, Timer, Trash2, TrendingUp, Upload, Users, UtensilsCrossed, Wallet, X, Zap, ClipboardList,
  ConciergeBell, Soup, Wheat, Salad, ScrollText, LineChart, CircleDollarSign, Wifi, WifiOff,
  Minimize2, Mail, UserPlus, Send, ListFilter, Percent, Palette, MapPin, Phone, Globe, Lock, Ban, Archive, Tag, Layers,
  Hash, User, Armchair, Hand, ScanLine, Link, Save, Image, ImagePlus, Eye, EyeOff, Utensils, Coins, CircleCheck,
  Ticket, Gauge, Hourglass, BadgeCheck, Calculator, Undo2, ChevronUp, FolderOpen,
  KeyRound, TriangleAlert, Server, Database, CalendarClock, FilePlus2,
  ArrowRightLeft, Merge, Split, Map as MapIcon, Move, CalendarPlus, Sun, Gamepad2, Trophy,
  type IconNode,
} from 'lucide';

/**
 * Curated icon registry (Lucide, ISC licence). Only icons listed here are
 * bundled. Add new ones here and reference them by key: <dc-icon name="chef" />.
 */
export const ICONS = {
  activity: Activity, arrowRight: ArrowRight, arrowUpRight: ArrowUpRight, cash: Banknote, bell: Bell, bellOff: BellOff,
  book: BookOpen, box: Box, building: Building2, calendar: CalendarDays, check: Check, checkAll: CheckCheck, chef: ChefHat,
  chevronDown: ChevronDown, chevronRight: ChevronRight, alert: CircleAlert, clock: Clock, command: Command, copy: Copy,
  card: CreditCard, download: Download, expand: Expand, external: ExternalLink, flame: Flame, water: GlassWater,
  serve: HandPlatter, history: History, info: Info, dashboard: LayoutDashboard, grid: LayoutGrid, leaf: Leaf,
  logout: LogOut, menu: Menu, minus: Minus, moon: Moon, package: Package, sidebar: PanelLeft, edit: Pencil, plus: Plus,
  print: Printer, qr: QrCode, receipt: Receipt, refresh: RefreshCw, undo: RotateCcw, search: Search, settings: Settings,
  shield: ShieldCheck, bag: ShoppingBag, sparkles: Sparkles, star: Star, store: Store, timer: Timer, trash: Trash2,
  trend: TrendingUp, upload: Upload, users: Users, utensils: UtensilsCrossed, wallet: Wallet, close: X, zap: Zap,
  orders: ClipboardList, concierge: ConciergeBell, soup: Soup, wheat: Wheat, salad: Salad, audit: ScrollText,
  chart: LineChart, money: CircleDollarSign, wifi: Wifi, wifiOff: WifiOff,
  shrink: Minimize2, mail: Mail, userPlus: UserPlus, send: Send, filter: ListFilter, percent: Percent, palette: Palette,
  pin: MapPin, phone: Phone, globe: Globe, lock: Lock, ban: Ban, archive: Archive, tag: Tag, layers: Layers, hash: Hash,
  user: User, chair: Armchair, hand: Hand, scan: ScanLine, link: Link, save: Save, image: Image, imagePlus: ImagePlus,
  eye: Eye, eyeOff: EyeOff, cutlery: Utensils, coins: Coins, checkCircle: CircleCheck, ticket: Ticket, gauge: Gauge,
  hourglass: Hourglass, badge: BadgeCheck, calculator: Calculator, undo2: Undo2, chevronUp: ChevronUp, folder: FolderOpen,
  key: KeyRound, warning: TriangleAlert, server: Server, database: Database, calendarClock: CalendarClock, filePlus: FilePlus2,
  transfer: ArrowRightLeft, merge: Merge, split: Split, floorPlan: MapIcon, move: Move, calendarPlus: CalendarPlus, sun: Sun,
  game: Gamepad2, trophy: Trophy,
} satisfies Record<string, IconNode>;

export type IconName = keyof typeof ICONS;
