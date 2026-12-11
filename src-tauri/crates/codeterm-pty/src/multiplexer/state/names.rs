use std::collections::HashSet;

use rand::seq::SliceRandom;

const ADJECTIVES: &[&str] = &[
    "admiring",
    "adoring",
    "agile",
    "amazing",
    "ancient",
    "bold",
    "brave",
    "bright",
    "calm",
    "charming",
    "cheerful",
    "clever",
    "cosmic",
    "crafty",
    "crisp",
    "curious",
    "dapper",
    "daring",
    "dazzling",
    "deft",
    "delightful",
    "dreamy",
    "eager",
    "eclectic",
    "elegant",
    "electric",
    "eloquent",
    "ethereal",
    "exuberant",
    "fancy",
    "fearless",
    "festive",
    "fierce",
    "focused",
    "friendly",
    "frosty",
    "gallant",
    "gentle",
    "gifted",
    "glowing",
    "golden",
    "graceful",
    "grand",
    "happy",
    "hardy",
    "heroic",
    "honest",
    "hopeful",
    "humble",
    "inspired",
    "jolly",
    "jovial",
    "jubilant",
    "keen",
    "kind",
    "lively",
    "lucid",
    "lucky",
    "luminous",
    "magical",
    "majestic",
    "mellow",
    "merry",
    "mighty",
    "mindful",
    "modest",
    "mystic",
    "noble",
    "nostalgic",
    "optimistic",
    "peaceful",
    "plucky",
    "polite",
    "proud",
    "quick",
    "quiet",
    "quirky",
    "radiant",
    "regal",
    "robust",
    "sage",
    "savvy",
    "serene",
    "sharp",
    "shiny",
    "silent",
    "silly",
    "sleek",
    "snappy",
    "sparkling",
    "spirited",
    "steady",
    "stellar",
    "sturdy",
    "sublime",
    "sunny",
    "swift",
    "tender",
    "thoughtful",
    "thriving",
    "tidy",
    "tranquil",
    "trusty",
    "valiant",
    "vibrant",
    "vigilant",
    "vivid",
    "warm",
    "whimsical",
    "wise",
    "witty",
    "zany",
    "zealous",
    "zen",
];

const NOTABLES: &[&str] = &[
    "newton", "curie", "tesla", "bohr", "darwin", "edison", "kelvin", "watt", "volta", "pascal",
    "halley", "hooke", "boyle", "joule", "ampere", "ohm", "fermi", "bell", "morse", "nobel",
    "planck", "turing", "lovelace", "hopper", "ritchie", "pasteur", "faraday", "mendel", "galileo",
    "kepler", "hertz", "watson", "franklin", "sagan", "hubble", "tycho", "euler", "gauss",
    "fermat", "monet", "dali", "goya", "klimt", "vermeer", "turner", "renoir", "manet", "degas",
    "munch", "klee", "miro", "rodin", "rubens", "raphael", "titian", "bach", "mozart", "verdi",
    "liszt", "chopin", "brahms", "haydn", "grieg", "bizet", "ravel", "holst", "elgar", "handel",
    "vivaldi", "puccini", "twain", "poe", "wilde", "dumas", "hugo", "verne", "orwell", "dante",
    "byron", "keats", "frost", "joyce", "camus", "tolkien", "austen", "dickens", "kafka", "ibsen",
    "cook", "drake", "polo", "hudson", "cabot", "scott", "amundsen", "columbus", "ford", "diesel",
    "wright", "fulton",
];

fn capitalize(word: &str) -> String {
    let mut chars = word.chars();
    match chars.next() {
        None => String::new(),
        Some(c) => c.to_uppercase().chain(chars).collect(),
    }
}

/// Generate a single-word Title Case mnemonic name like "Curie" or "Monet".
/// Short, easy-to-say surnames across science/art/music/letters/exploration.
/// Adjectives stay around as a fallback when the notables list is exhausted.
pub fn generate_tab_name() -> String {
    let mut rng = rand::thread_rng();
    let name = NOTABLES
        .choose(&mut rng)
        .copied()
        .or_else(|| ADJECTIVES.choose(&mut rng).copied())
        .unwrap_or("Tab");
    capitalize(name)
}

/// Two tab titles collide when they match trimmed and case-insensitively.
pub fn title_key(title: &str) -> String {
    title.trim().to_lowercase()
}

pub fn generate_unique_tab_name<'a>(existing: impl IntoIterator<Item = &'a str>) -> String {
    let occupied: HashSet<String> = existing.into_iter().map(title_key).collect();
    unique_pool_name(&occupied)
}

/// A random free notable, else a random free adjective, else the first free `Tab<n>`.
pub fn unique_pool_name(occupied: &HashSet<String>) -> String {
    free_pool_name(occupied).unwrap_or_else(|| {
        (2..)
            .map(|index| format!("Tab{index}"))
            .find(|candidate| !occupied.contains(&title_key(candidate)))
            .expect("unbounded Tab<n> names")
    })
}

fn free_pool_name(occupied: &HashSet<String>) -> Option<String> {
    let mut rng = rand::thread_rng();
    [NOTABLES, ADJECTIVES].into_iter().find_map(|names| {
        let free: Vec<&str> = names
            .iter()
            .copied()
            .filter(|name| !occupied.contains(*name))
            .collect();
        free.choose(&mut rng).map(|name| capitalize(name))
    })
}

/// `requested` when its key is free. Otherwise a requested pool name becomes another free pool
/// name, and any other title (or an exhausted pool) takes the first free ` 2`, ` 3`, ... suffix.
pub fn distinct_title(requested: &str, occupied: &HashSet<String>) -> String {
    let key = title_key(requested);
    if !occupied.contains(&key) {
        return requested.to_string();
    }
    let pooled = NOTABLES.contains(&key.as_str()) || ADJECTIVES.contains(&key.as_str());
    if let Some(name) = pooled.then(|| free_pool_name(occupied)).flatten() {
        return name;
    }
    let base = requested.trim();
    (2..)
        .map(|index| format!("{base} {index}"))
        .find(|candidate| !occupied.contains(&title_key(candidate)))
        .expect("unbounded numeric suffixes")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unique_name_avoids_existing_tab_titles() {
        let occupied: Vec<String> = NOTABLES
            .iter()
            .take(NOTABLES.len() - 1)
            .map(|name| capitalize(name))
            .collect();
        let available = capitalize(NOTABLES.last().unwrap());

        let generated = generate_unique_tab_name(occupied.iter().map(String::as_str));

        assert_eq!(generated, available);
    }
}
