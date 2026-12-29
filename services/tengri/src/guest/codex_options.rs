use serde_json::{Value, json};

#[derive(Debug, Default)]
pub struct CodexOptions {
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    fast_mode: Option<bool>,
}

impl CodexOptions {
    pub fn parse(
        model: String,
        reasoning_effort: String,
        fast_mode: Option<bool>,
    ) -> Result<Self, &'static str> {
        if model.len() > 160
            || !model.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':' | b'/')
            })
        {
            return Err("invalid Codex model");
        }
        let reasoning_effort = match reasoning_effort.as_str() {
            "" => None,
            "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra"
            | "persistent" => Some(reasoning_effort),
            _ => return Err("invalid Codex reasoning effort"),
        };
        Ok(Self {
            model: if model.is_empty() { None } else { Some(model) },
            reasoning_effort,
            fast_mode,
        })
    }

    // Tier is a top-level parameter of both thread/start and turn/start. Omitting
    // it preserves the native choice, so an explicit switch off must send default.
    pub fn with_speed(&self, mut params: Value) -> Value {
        if let Some(fast) = self.fast_mode {
            params["serviceTier"] = Value::from(if fast { "priority" } else { "default" });
        }
        params
    }

    pub fn thread_config(&self) -> Option<Value> {
        self.reasoning_effort
            .as_ref()
            .map(|effort| json!({"model_reasoning_effort": effort}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_model_does_not_override_the_owners_reasoning() {
        let options = CodexOptions::parse("gpt-6.3-astra".into(), String::new(), None).unwrap();
        assert_eq!(options.model.as_deref(), Some("gpt-6.3-astra"));
        assert_eq!(options.thread_config(), None);
    }

    #[test]
    fn persistent_effort_is_forwarded_to_the_guest_thread() {
        let options =
            CodexOptions::parse("gpt-6.3-astra".into(), "persistent".into(), None).unwrap();
        assert_eq!(
            options.thread_config(),
            Some(json!({"model_reasoning_effort": "persistent"}))
        );
    }

    #[test]
    fn omitted_options_preserve_existing_guest_and_thread_settings() {
        let options = CodexOptions::parse(String::new(), String::new(), None).unwrap();
        assert_eq!(options.with_speed(json!({})), json!({}));
        assert_eq!(json!(options.model), Value::Null);
        assert_eq!(options.thread_config(), None);
    }

    #[test]
    fn speed_is_independent_of_reasoning_on_new_and_existing_threads() {
        for (fast, tier) in [(true, "priority"), (false, "default")] {
            let options =
                CodexOptions::parse("gpt-6.3-astra".into(), "persistent".into(), Some(fast))
                    .unwrap();
            assert_eq!(
                options.with_speed(json!({"config": options.thread_config()})),
                json!({"config":{"model_reasoning_effort":"persistent"}, "serviceTier":tier})
            );
            assert_eq!(
                options.with_speed(json!({"effort": options.reasoning_effort})),
                json!({"effort":"persistent", "serviceTier":tier})
            );
        }
    }

    #[test]
    fn rejects_invalid_model_and_effort_values() {
        for model in ["gpt-6.3-astra\n", "gpt 6.3 astra", &"m".repeat(161)] {
            assert!(CodexOptions::parse(model.into(), "high".into(), None).is_err());
        }
        assert!(CodexOptions::parse("gpt-6.3-astra".into(), "unknown".into(), None).is_err());
    }
}
