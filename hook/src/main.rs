use std::io::{self, Read};
use synapse_skill_hook::{handle_pre_invocation, PreInvocationInput};

fn main() {
    let mut raw = String::new();
    if io::stdin().read_to_string(&mut raw).is_err() {
        println!("{{}}");
        return;
    }
    let input = serde_json::from_str::<PreInvocationInput>(raw.trim()).unwrap_or_default();
    let out = handle_pre_invocation(&input, None);
    match serde_json::to_string(&out) {
        Ok(json) => println!("{json}"),
        Err(_) => println!("{{}}"),
    }
}
