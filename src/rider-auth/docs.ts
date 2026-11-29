import { INestApplication } from "@nestjs/common";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { RiderAuthModule } from "./module";
export function setupRiderAuthDocs(app: INestApplication) {
  if (process.env.NODE_ENV === "production" && process.env.ENABLE_SWAGGER !== "true") return;
  const spec = new DocumentBuilder()
    .setTitle("MotoSync rider authentication")
    .setVersion("1")
    .addBearerAuth()
    .build();
  SwaggerModule.setup(
    "docs/rider-auth",
    app,
    SwaggerModule.createDocument(app, spec, { include: [RiderAuthModule] }),
    { useGlobalPrefix: true },
  );
}
