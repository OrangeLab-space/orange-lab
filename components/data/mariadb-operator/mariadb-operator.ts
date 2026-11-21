import { Application, config } from '@orangelab/pulumi';
import * as pulumi from '@pulumi/pulumi';

export class MariaDBOperator extends pulumi.ComponentResource {
    private readonly app: Application;

    constructor(
        private readonly name: string,
        opts?: pulumi.ResourceOptions,
    ) {
        super('orangelab:data:MariaDBOperator', name, {}, opts);

        this.app = new Application(this, name);

        this.createCRDs();
        this.createChart();
    }

    private createCRDs() {
        this.app.addHelmChart(
            `${this.name}-crds`,
            {
                chart: 'mariadb-operator-crds',
                repo: 'https://mariadb-operator.github.io/mariadb-operator',
            },
            {
                dependsOn: [this.app.storage].filter(Boolean) as pulumi.Resource[],
            },
        );
    }

    private createChart() {
        const monitoring = config.enableMonitoring();
        this.app.addHelmChart(
            this.name,
            {
                chart: 'mariadb-operator',
                repo: 'https://mariadb-operator.github.io/mariadb-operator',
                values: {
                    affinity: this.app.nodes.getAffinity(),
                    crds: { enabled: false },
                    logLevel: this.app.debug ? 'DEBUG' : 'INFO',
                    metrics: {
                        enabled: monitoring,
                        serviceMonitor: {
                            enabled: monitoring,
                        },
                    },
                    webhook: {
                        certManager: {
                            enabled: true,
                        },
                        resources: {
                            requests: { cpu: '10m', memory: '64Mi' },
                            limits: { cpu: '500m', memory: '128Mi' },
                        },
                    },
                    certController: {
                        resources: {
                            requests: { cpu: '50m', memory: '128Mi' },
                            limits: { cpu: '500m', memory: '256Mi' },
                        },
                    },
                    resources: {
                        requests: { cpu: '50m', memory: '256Mi' },
                        limits: { cpu: '500m', memory: '512Mi' },
                    },
                },
            },
            { dependsOn: [...this.app.helmReleases] },
        );
    }
}
