import { setupRiderAuthDocs } from "./rider-auth/docs";
import {
  requestLogging,
  ApiExceptionFilter,
} from "./common/http-observability";
import { NestFactory } from "@nestjs/core";
import { ValidationPipe } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import helmet from "helmet";
import compression from "compression";
import { AppModule } from "./app.module";

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const configService = app.get(ConfigService);

  const apiPrefix = configService.get("API_PREFIX") || "/api/v1";
  const corsOrigin = (
    configService.get<string>("CORS_ORIGIN") ||
    "http://localhost:5173,http://localhost:5174,http://localhost:8081"
  )
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  app.setGlobalPrefix(apiPrefix);
  setupRiderAuthDocs(app);
  app.enableCors({
    origin: corsOrigin,
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-MotoSync-Client"],
  });
  app.use(requestLogging);
  app.useGlobalFilters(new ApiExceptionFilter());
  app.use(helmet());
  app.use(compression());
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  const port = configService.get("PORT") || 4000;
  await app.listen(port);
  process.send?.({ listeningPort: app.getHttpServer().address().port });
  console.log(
    `🚀 MotoSync API running on: http://localhost:${port}${apiPrefix}`,
  );
}
bootstrap();

