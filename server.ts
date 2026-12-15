import dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';

import { adminDb, adminInitError } from './server/firebaseAdmin';
import { registerAuthRoutes, seedDefaultAdmin, syncRevokedTokens, validateSessionSecretConfig } from './server/auth';
import { registerSyncRoutes, initSyncRegistryListener } from './server/sync';
import { registerCommuneRoutes, ensureCommunesIndexInitialized } from './server/communes';
import { registerFeatureRoutes, ensureFeatureStoreInitialized } from './server/features';
import { registerRasterRoutes } from './server/rasters';
import { registerBattleRoutes } from './server/battles';
import { registerOtherRoutes } from './server/other';

// Validate security session secret configuration
validateSessionSecretConfig();

// Execute initial background tasks
seedDefaultAdmin();
syncRevokedTokens();
initSyncRegistryListener();

async function startServer() {
  const app = express();
  const isDev = process.env.NODE_ENV !== 'production';
  // In development, the dev server must always run on port 3000 (AI Studio constraint).
  // In production (Cloud Run), listen on process.env.PORT (e.g. 8080).
  const PORT = isDev ? 3000 : (parseInt(process.env.PORT || '8080', 10) || 8080);

  // Security Headers
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // Tiered body parser configuration:
  // 1. Heavy upload routes define their own limits after authentication
  // 2. All standard API routes are capped at 3MB to protect RAM and Cloud Run resources
  const HEAVY_PAYLOAD_ROUTES = new Set([
    '/api/features/batch',
    '/api/battles/upload-hoso',
    '/api/communes/batch',
  ]);

  const standardJsonParser = express.json({ limit: '3mb' });
  const standardUrlencodedParser = express.urlencoded({ extended: true, limit: '3mb' });

  app.use((req, res, next) => {
    if (HEAVY_PAYLOAD_ROUTES.has(req.path)) {
      return next();
    }
    standardJsonParser(req, res, (err) => {
      if (err) return next(err);
      standardUrlencodedParser(req, res, next);
    });
  });

  // Status endpoint for Pure Firebase Admin SDK
  app.get('/api/admin/firebase-status', (req, res) => {
    res.json({
      adminSdkActive: Boolean(adminDb),
      keyDetected: Boolean(process.env.FIREBASE_PRIVATE_KEY || process.env.firebase_private_key),
      error: adminInitError,
      projectId: 'alien-repeater-wn50x',
      databaseId: 'ai-studio-hthngwebgistmkim-aaf22399-a445-427d-9141-71aeb2891a9b',
      serverMode: '100% Pure Firebase Admin SDK',
    });
  });

  // Register modularized API routes
  registerAuthRoutes(app);
  registerSyncRoutes(app);
  registerCommuneRoutes(app);
  registerFeatureRoutes(app);
  registerRasterRoutes(app);
  registerBattleRoutes(app);
  registerOtherRoutes(app);

  // Global error handler middleware for Express (handles PayloadTooLargeError, JSON syntax errors)
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err) {
      if (err.type === 'entity.too.large' || err.status === 413) {
        return res.status(413).json({
          error: 'Kích thước dữ liệu gửi lên quá lớn (vượt quá giới hạn cho phép). Vui lòng kiểm tra dung lượng hoặc chia nhỏ tệp.',
        });
      }
      if (err.type === 'entity.parse.failed' || err instanceof SyntaxError) {
        return res.status(400).json({
          error: 'Dữ liệu JSON gửi lên máy chủ không hợp lệ.',
        });
      }
      console.error('[Express Error]', err);
      return res.status(err.status || 500).json({
        error: err.message || 'Lỗi xử lý yêu cầu máy chủ',
      });
    }
    next();
  });

  // Vite middleware for development / Static files for production
  if (isDev) {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');

    // 1. Serve Vite hashed assets (/assets/*.js, *.css) with 1-year immutable cache
    app.use('/assets', express.static(path.join(distPath, 'assets'), {
      maxAge: '1y',
      immutable: true,
      etag: true,
    }));

    // 2. Serve other static assets (favicon, images, json) with 1-day cache
    app.use(express.static(distPath, {
      maxAge: '1d',
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'public, no-cache, must-revalidate');
        }
      },
    }));

    // 3. SPA fallback: index.html with no-cache so browsers always get fresh bundle links
    app.get('*', (req, res) => {
      res.setHeader('Cache-Control', 'public, no-cache, must-revalidate');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
    ensureFeatureStoreInitialized().catch((err) => {
      console.warn('[Server] Pre-warm feature store warning:', err?.message || err);
    });
    ensureCommunesIndexInitialized().catch((err) => {
      console.warn('[Server] Pre-warm communes index warning:', err?.message || err);
    });
  });
}

startServer();
