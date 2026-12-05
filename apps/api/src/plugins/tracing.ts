import { context, propagation, type Span, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import type { FastifyInstance } from "fastify";

/**
 * OpenTelemetry request tracing (P5.12, ADR-014). One server span per request, joined to the caller's
 * trace via the W3C `traceparent` header, exported over OTLP/HTTP when OTEL_EXPORTER_OTLP_ENDPOINT is set.
 * Without an endpoint no SDK is installed and the API calls are no-ops. DB/Redis/RPC child spans come with
 * the Phase 7 observability work.
 */
let provider: NodeTracerProvider | null = null;

export function startTracing(endpoint: string | undefined, serviceName: string): () => Promise<void> {
  if (!endpoint || provider) return async () => undefined;
  provider = new NodeTracerProvider({
    resource: resourceFromAttributes({ "service.name": serviceName }),
    spanProcessors: [
      new BatchSpanProcessor(new OTLPTraceExporter({ url: `${endpoint.replace(/\/$/, "")}/v1/traces` })),
    ],
  });
  provider.register({ propagator: new W3CTraceContextPropagator() });
  return async () => {
    await provider?.shutdown();
    provider = null;
  };
}

declare module "fastify" {
  interface FastifyRequest {
    otelSpan: Span | null;
  }
}

export function registerRequestTracing(app: FastifyInstance) {
  const tracer = trace.getTracer("arb-api");
  app.decorateRequest("otelSpan", null);
  app.addHook("onRequest", async (req) => {
    const parent = propagation.extract(context.active(), req.headers);
    req.otelSpan = tracer.startSpan(
      `${req.method} ${req.routeOptions.url ?? req.url}`,
      {
        kind: SpanKind.SERVER,
        attributes: { "http.request.method": req.method, "url.path": req.url, "request.id": req.id },
      },
      parent,
    );
  });
  app.addHook("onResponse", async (req, reply) => {
    const span = req.otelSpan;
    if (!span) return;
    span.setAttribute("http.response.status_code", reply.statusCode);
    if (req.principal) span.setAttribute("enduser.id", req.principal.userId);
    if (reply.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
    span.end();
  });
}
