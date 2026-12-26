# Kubeschema 0.1.0

First GitHub release for VS Code and Zed.

- Choose Kubernetes and custom resource schemas per YAML document, including files with multiple resources.
- Complete resource templates and validate fields as the manifest changes.
- Explore Helm values and open the chart on Artifact Hub.
- Resolve kind v1alpha4 cluster configurations using SchemaStore.

Download the VSIX for VS Code or the Zed archive with its bundled server. Follow the [installation guide](https://github.com/m1xxos/kubeschema#install). Initial remote schema downloads require network access. The Terraform provider resources tf.upbound.io/v1beta1 ProviderConfig and Workspace need explicit schema overrides.

Tested on macOS with 230 core and protocol tests, 32 VS Code 1.150.0 integration tests and a manual Zed check for Deployment validation and completion. In Zed, some suggestions insert the field name only. Add the colon when needed. The video illustrates the workflow.
