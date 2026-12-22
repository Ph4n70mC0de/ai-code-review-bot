export type MetricUnit = 'Count' | 'Milliseconds' | 'Seconds' | 'None';

export interface MetricEntry {
  readonly name: string;
  readonly value: number;
  readonly unit?: MetricUnit | undefined;
}

export interface MetricsEmitter {
  emit(metrics: readonly MetricEntry[], properties?: Record<string, unknown>): void;
  increment(name: string, value?: number, properties?: Record<string, unknown>): void;
}

export interface CreateMetricsEmitterOptions {
  readonly namespace?: string | undefined;
  readonly environment: string;
  readonly sink?: ((line: string) => void) | undefined;
  readonly now?: (() => number) | undefined;
}

export const DEFAULT_METRICS_NAMESPACE = 'AiCodeReviewBot';

/**
 * Zero-dependency AWS CloudWatch Embedded Metric Format (EMF) emitter.
 * Writes structured `_aws.CloudWatchMetrics` JSON lines directly to stdout/Logs.
 */
export function createMetricsEmitter(options: CreateMetricsEmitterOptions): MetricsEmitter {
  const namespace = options.namespace ?? DEFAULT_METRICS_NAMESPACE;
  const environment = options.environment;
  const sink =
    options.sink ??
    ((line: string) => {
      process.stdout.write(`${line}\n`);
    });
  const now = options.now ?? (() => Date.now());

  const emit = (
    metrics: readonly MetricEntry[],
    properties: Record<string, unknown> = {},
  ): void => {
    if (metrics.length === 0) {
      return;
    }

    const metricDefs = metrics.map((m) => ({
      Name: m.name,
      Unit: m.unit ?? 'Count',
    }));

    const payload: Record<string, unknown> = {
      ...properties,
      Environment: environment,
      _aws: {
        Timestamp: now(),
        CloudWatchMetrics: [
          {
            Namespace: namespace,
            Dimensions: [['Environment']],
            Metrics: metricDefs,
          },
        ],
      },
    };

    for (const metric of metrics) {
      payload[metric.name] = metric.value;
    }

    sink(JSON.stringify(payload));
  };

  return {
    emit,
    increment(name: string, value = 1, properties?: Record<string, unknown>): void {
      emit([{ name, value, unit: 'Count' }], properties);
    },
  };
}
