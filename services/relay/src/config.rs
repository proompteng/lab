use serde::Deserialize;
use std::{collections::BTreeSet, path::Path};
use tonic::Status;

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Namespace {
    pub name: String,
    pub uid: String,
}

#[cfg(test)]
mod tests {
    #[test]
    fn generated_production_registration_passes_the_runtime_parser() {
        let config = super::Config::parse(include_bytes!(
            "../../../argocd/applications/relay/config.json"
        ))
        .expect("generated connector configuration must satisfy the runtime contract");
        let agents = config
            .connectors
            .iter()
            .find_map(|connector| match connector {
                super::Connector::Mcp { id, operations, .. } if id == "agents" => Some(operations),
                _ => None,
            })
            .expect("agents MCP connector must be registered");
        let start = agents
            .iter()
            .find(|op| op.operation.name == "start_run")
            .expect("agents.start_run operation must be registered");
        assert_eq!(
            start.reconcile,
            Some(crate::mcp::Reconciliation::AgentsStartRun {
                tool: "get_run".into()
            })
        );
        for op in agents {
            let expected_recovery = matches!(
                op.operation.name.as_str(),
                "start_run" | "get_run" | "get_result"
            );
            assert_eq!(
                op.operation.result_recovery.is_some(),
                expected_recovery,
                "unexpected result_recovery policy on agents operation {}",
                op.operation.name
            );
        }
    }

    #[test]
    fn federation_probe_registration_passes_the_runtime_parser() {
        super::Config::parse(include_bytes!("../examples/google-project.json"))
            .expect("the federation probe must use the current operation contract");
    }
}
#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Connector {
    Kubernetes {
        id: String,
        endpoint: String,
        ca_file: String,
        token_file: String,
        namespaces: Vec<Namespace>,
    },
    Http {
        id: String,
        endpoint: String,
        ca_file: Option<String>,
        authentication: crate::credentials::Authentication,
        operations: Vec<crate::http::HttpOperation>,
    },
    Cli {
        id: String,
        operations: Vec<crate::cli::CliOperation>,
    },
    Mcp {
        id: String,
        transport: crate::mcp::Transport,
        operations: Vec<crate::mcp::McpOperation>,
    },
}
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub version: u32,
    pub connectors: Vec<Connector>,
}
pub(crate) fn identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"-_.".contains(&b))
}
impl Config {
    pub fn parse(bytes: &[u8]) -> Result<Self, Status> {
        if bytes.len() > 262_144 {
            return Err(Status::invalid_argument(
                "Relay configuration exceeds its byte budget",
            ));
        }
        let config: Self = serde_json::from_slice(bytes)
            .map_err(|_| Status::invalid_argument("invalid Relay configuration"))?;
        if config.version != 1 || config.connectors.is_empty() || config.connectors.len() > 32 {
            return Err(Status::invalid_argument(
                "invalid Relay configuration version or size",
            ));
        }
        let mut connectors = BTreeSet::new();
        for connector in &config.connectors {
            let id = match connector {
                Connector::Kubernetes { id, .. }
                | Connector::Http { id, .. }
                | Connector::Cli { id, .. } => id,
                Connector::Mcp { id, .. } => id,
            };
            if !identifier(id) || id.contains('.') || !connectors.insert(id) {
                return Err(Status::invalid_argument(
                    "invalid or duplicate connector ID",
                ));
            }
            match connector {
                Connector::Kubernetes {
                    endpoint,
                    ca_file,
                    token_file,
                    namespaces,
                    ..
                } => {
                    let url = reqwest::Url::parse(endpoint)
                        .map_err(|_| Status::invalid_argument("invalid cluster endpoint"))?;
                    if url.scheme() != "https"
                        || url.host_str().is_none()
                        || !url.username().is_empty()
                        || url.password().is_some()
                        || url.path() != "/"
                        || url.query().is_some()
                        || url.fragment().is_some()
                        || !Path::new(ca_file).is_absolute()
                        || !Path::new(token_file).is_absolute()
                        || namespaces.is_empty()
                        || namespaces.len() > 128
                    {
                        return Err(Status::invalid_argument(
                            "invalid Kubernetes connector registration",
                        ));
                    }
                    let mut names = BTreeSet::new();
                    let mut uids = BTreeSet::new();
                    for namespace in namespaces {
                        if !crate::kubernetes::name(&namespace.name)
                            || uuid::Uuid::parse_str(&namespace.uid).is_err()
                            || !names.insert(&namespace.name)
                            || !uids.insert(&namespace.uid)
                        {
                            return Err(Status::invalid_argument("invalid namespace registration"));
                        }
                    }
                }
                Connector::Http {
                    endpoint,
                    ca_file,
                    authentication,
                    operations,
                    ..
                } => {
                    crate::http::validate(endpoint, ca_file.as_deref(), authentication, operations)
                        .map_err(|_| {
                            Status::invalid_argument("invalid HTTP connector registration")
                        })?;
                }
                Connector::Cli { operations, .. } => {
                    crate::cli::validate(operations).map_err(|_| {
                        Status::invalid_argument("invalid CLI connector registration")
                    })?;
                }
                Connector::Mcp {
                    transport,
                    operations,
                    ..
                } => {
                    crate::mcp::validate(transport, operations).map_err(|_| {
                        Status::invalid_argument("invalid upstream MCP registration")
                    })?;
                }
            }
        }
        Ok(config)
    }
}
