use serde_json::{Map, Value};

fn member_path(member: &str) -> Option<Vec<String>> {
    if member.is_empty() || member.len() > 4096 {
        return None;
    }
    if !member.starts_with('/') {
        return (member.len() <= 64).then(|| vec![member.to_owned()]);
    }
    let segments: Vec<_> = member[1..].split('/').collect();
    if segments.len() > 8 {
        return None;
    }
    segments
        .into_iter()
        .map(|segment| {
            let mut decoded = String::new();
            let mut chars = segment.chars();
            while let Some(character) = chars.next() {
                if character != '~' {
                    decoded.push(character);
                } else {
                    decoded.push(match chars.next()? {
                        '0' => '~',
                        '1' => '/',
                        _ => return None,
                    });
                }
            }
            Some(decoded)
        })
        .collect()
}

pub(super) fn valid_member(member: &str) -> bool {
    member_path(member).is_some()
}

pub(super) fn project(source: &Map<String, Value>, members: &[String]) -> Map<String, Value> {
    let mut result = Map::new();
    for member in members {
        if let Some(path) = member_path(member) {
            copy_path(source, &mut result, &path);
        }
    }
    result
}

fn copy_path(source: &Map<String, Value>, target: &mut Map<String, Value>, path: &[String]) {
    let Some((key, rest)) = path.split_first() else {
        return;
    };
    let Some(value) = source.get(key) else {
        return;
    };
    if rest.is_empty() {
        target.insert(key.clone(), value.clone());
    } else if let Some(source) = value.as_object() {
        let target = target
            .entry(key.clone())
            .or_insert_with(|| Value::Object(Map::new()));
        if let Some(target) = target.as_object_mut() {
            copy_path(source, target, rest);
        }
    }
}
