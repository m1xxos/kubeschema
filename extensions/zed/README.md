# Kubeschema for Zed

Schema-driven completion and validation for Kubernetes YAML — including CRDs — with the schema
chosen from each document's `apiVersion` and `kind` rather than the file path.

## Setup

Zed's YAML support is built in, and this extension wraps it rather than replacing it. Turn off
Zed's own instance so you are not running two servers:

```jsonc
{
  "languages": {
    "YAML": { "language_servers": ["kubeschema", "!yaml-language-server"] }
  },
  "lsp": {
    "kubeschema": {
      "settings": {
        "yaml": {
          "validate": true,
          // redhat's built-in CRD auto-detect drops every core `v1` resource and 404s on
          // unknown groups; kubeschema replaces it.
          "kubernetesCRDStore": { "enable": false }
        },
        "kubeschema": {
          "ignore": ["**/templates/**", "**/charts/**"]
        }
      }
    }
  }
}
```

Formatting, folding and everything else still come from yaml-language-server, because the proxy
*is* yaml-language-server with schema resolution rewired.

## Developing against a local checkout

```jsonc
{
  "lsp": {
    "kubeschema": {
      "binary": {
        "path": "/absolute/path/to/k8s-coding-extension/packages/lsp-proxy/bin/kubeschema-lsp.mjs",
        "arguments": ["--stdio"]
      }
    }
  }
}
```

Note this needs the script to be executable, or point `path` at `node` and pass the script as the
first argument.
