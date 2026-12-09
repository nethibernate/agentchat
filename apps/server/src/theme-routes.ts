import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { COLOR_MODES, DEFAULT_THEME, type ColorMode, type ThemeChoice, type ThemeList, type User } from '@agentchat/shared';
import type { Auth } from './auth.ts';
import { HttpError } from './store.ts';
import { ThemeError, type ThemeLibrary } from './themes.ts';

// Themes: everyone picks their own look from the installed ones; only the
// creator sets the default and installs or removes themes (a theme could
// dress a "deny" button as "allow", so not everyone may add one).

const choiceSchema = z.object({ id: z.string().max(40), options: z.record(z.string(), z.string().max(20)).default({}) });

// Theme files may only use what comes from this server. Even a CSS check that
// misses something cannot send what is on screen anywhere else.
export const THEME_CSP = "default-src 'none'; style-src 'self'; img-src 'self' data:; font-src 'self' data:";

export interface ThemeRouteDeps {
  auth: Auth;
  themes: ThemeLibrary;
  requireUser(req: FastifyRequest): User;
  requireOwner(req: FastifyRequest): User;
}

export function registerThemeRoutes(app: FastifyInstance, { auth, themes, requireUser, requireOwner }: ThemeRouteDeps) {
  const storedDefault = (): ThemeChoice => {
    try { return JSON.parse(auth.getSetting('default_theme') ?? 'null') as ThemeChoice ?? DEFAULT_THEME; } catch { return DEFAULT_THEME; }
  };
  const defaultTheme = () => themes.resolve(storedDefault(), DEFAULT_THEME);
  const guard = <T>(fn: () => T): T => {
    try { return fn(); } catch (e) { if (e instanceof ThemeError) throw new HttpError(400, e.message); throw e; }
  };

  // The default is public: the login screen uses it too.
  app.get('/api/themes', async (): Promise<ThemeList> => ({ themes: themes.list(), default: defaultTheme() }));

  // What this person sees: their pick, or the default.
  app.get('/api/me/theme', async req => {
    const me = requireUser(req);
    return { picked: auth.getTheme(me.id), effective: themes.resolve(auth.getTheme(me.id), defaultTheme()), colorMode: auth.getColorMode(me.id) };
  });

  app.put('/api/me/theme', async req => {
    const me = requireUser(req);
    const body = z.object({ theme: choiceSchema.nullable() }).parse(req.body);
    if (body.theme) {
      const bad = themes.validChoice(body.theme);
      if (bad) throw new HttpError(400, bad);
    }
    auth.setTheme(me.id, body.theme);
    return { picked: body.theme, effective: themes.resolve(body.theme, defaultTheme()) };
  });

  // Light, dark, or follow the computer: for every theme.
  app.put('/api/me/color-mode', async req => {
    const me = requireUser(req);
    const { mode } = z.object({ mode: z.enum(COLOR_MODES as [ColorMode, ...ColorMode[]]) }).parse(req.body);
    auth.setColorMode(me.id, mode);
    return { colorMode: mode };
  });

  app.put('/api/themes/default', async req => {
    requireOwner(req);
    const choice = choiceSchema.parse(req.body);
    const bad = themes.validChoice(choice);
    if (bad) throw new HttpError(400, bad);
    auth.setSetting('default_theme', JSON.stringify(choice));
    return { default: defaultTheme() };
  });

  // Install a theme from a .zip (base64), like the AI member import.
  app.post('/api/themes/install', { bodyLimit: 8 * 1024 * 1024 }, async req => {
    requireOwner(req);
    const b = z.object({ name: z.string().max(200), data: z.string(), overwrite: z.boolean().optional(), dryRun: z.boolean().optional() }).parse(req.body);
    if (!/\.zip$/i.test(b.name)) throw new HttpError(400, '主题要打包成 .zip');
    const bytes = new Uint8Array(Buffer.from(b.data, 'base64'));
    if (b.dryRun) {
      const { manifest } = guard(() => themes.inspectZip(bytes));
      return { theme: manifest, exists: themes.exists(manifest.id) };
    }
    const theme = guard(() => themes.install(bytes, !!b.overwrite));
    return { theme, themes: themes.list() };
  });

  app.delete('/api/themes/:id', async req => {
    requireOwner(req);
    const { id } = req.params as { id: string };
    guard(() => themes.remove(id));
    return { themes: themes.list(), default: defaultTheme() };
  });

  // The theme's own files. Public (the login screen is themed too); a theme holds nothing secret.
  app.get('/themes/:id/*', async (req, reply) => {
    const { id, '*': path } = req.params as { id: string; '*': string };
    const f = themes.file(id, path);
    if (!f) return reply.code(404).send({ error: 'not found' });
    return reply
      .header('content-type', f.type)
      .header('content-security-policy', THEME_CSP)
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'no-cache')
      .send(f.body);
  });
}
