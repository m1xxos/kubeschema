use zed_extension_api::{
    self as zed, settings::LspSettings, Command, LanguageServerId,
    LanguageServerInstallationStatus, Result, Worktree,
};

const PACKAGE_NAME: &str = "@kubeschema/lsp-proxy";
const SERVER_PATH: &str = "node_modules/@kubeschema/lsp-proxy/bin/kubeschema-lsp.mjs";

struct KubeschemaExtension {
    /// Version we installed this session, so repeated `language_server_command` calls (Zed asks
    /// again on every worktree and on restart) do not re-hit the npm registry.
    installed_version: Option<String>,
}

impl KubeschemaExtension {
    fn server_script_path(&mut self, id: &LanguageServerId) -> Result<String> {
        if self.installed_version.is_some() && std::path::Path::new(SERVER_PATH).is_file() {
            return Ok(SERVER_PATH.to_string());
        }

        zed::set_language_server_installation_status(
            id,
            &LanguageServerInstallationStatus::CheckingForUpdate,
        );

        let installed = zed::npm_package_installed_version(PACKAGE_NAME)?;
        let latest = match zed::npm_package_latest_version(PACKAGE_NAME) {
            Ok(version) => version,
            Err(_) if std::path::Path::new(SERVER_PATH).is_file() && installed.is_some() => {
                self.installed_version = installed;
                return Ok(SERVER_PATH.to_string());
            }
            Err(error) => return Err(error),
        };

        if installed.as_deref() != Some(latest.as_str())
            || !std::path::Path::new(SERVER_PATH).is_file()
        {
            zed::set_language_server_installation_status(
                id,
                &LanguageServerInstallationStatus::Downloading,
            );
            zed::npm_install_package(PACKAGE_NAME, &latest)?;
        }

        self.installed_version = Some(latest);
        Ok(SERVER_PATH.to_string())
    }
}

impl zed::Extension for KubeschemaExtension {
    fn new() -> Self {
        Self {
            installed_version: None,
        }
    }

    fn language_server_command(
        &mut self,
        language_server_id: &LanguageServerId,
        worktree: &Worktree,
    ) -> Result<Command> {
        let settings = LspSettings::for_worktree("kubeschema", worktree).ok();

        // An explicit binary wins. This is how you point Zed at a checkout of the proxy while
        // developing it, before anything is published to npm.
        if let Some(binary) = settings.as_ref().and_then(|s| s.binary.as_ref()) {
            if let Some(path) = binary.path.clone() {
                return Ok(Command {
                    command: path,
                    args: binary
                        .arguments
                        .clone()
                        .unwrap_or_else(|| vec!["--stdio".to_string()]),
                    env: binary
                        .env
                        .clone()
                        .map(|env| env.into_iter().collect())
                        .unwrap_or_default(),
                });
            }
        }

        let script = self.server_script_path(language_server_id)?;

        Ok(Command {
            // Zed's managed Node, not whatever happens to be on PATH.
            command: zed::node_binary_path()?,
            args: vec![script, "--stdio".to_string()],
            env: Default::default(),
        })
    }

    /// Settings reach two consumers through one block: `settings.yaml.*` is forwarded to the real
    /// yaml-language-server, `settings.kubeschema.*` is read by the proxy itself.
    fn language_server_workspace_configuration(
        &mut self,
        _language_server_id: &LanguageServerId,
        worktree: &Worktree,
    ) -> Result<Option<serde_json::Value>> {
        Ok(LspSettings::for_worktree("kubeschema", worktree)
            .ok()
            .and_then(|settings| settings.settings))
    }

    fn language_server_initialization_options(
        &mut self,
        _language_server_id: &LanguageServerId,
        worktree: &Worktree,
    ) -> Result<Option<serde_json::Value>> {
        let settings = LspSettings::for_worktree("kubeschema", worktree).ok();

        // Prefer explicit initialization options, but fall back to the settings block so a user
        // who only wrote `settings` still gets kubeschema configured before the first didOpen.
        Ok(settings.and_then(|s| s.initialization_options.or(s.settings)))
    }
}

zed::register_extension!(KubeschemaExtension);
