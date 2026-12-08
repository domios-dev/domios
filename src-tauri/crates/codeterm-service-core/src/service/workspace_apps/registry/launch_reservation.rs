use super::WorkspaceAppsRegistry;

pub(in super::super) struct LaunchReservation<'a> {
    registry: &'a WorkspaceAppsRegistry,
    slug: String,
}

impl Drop for LaunchReservation<'_> {
    fn drop(&mut self) {
        self.registry.launch_reservations.lock().remove(&self.slug);
        self.registry.launch_ready.notify_all();
    }
}

impl WorkspaceAppsRegistry {
    pub(in super::super) fn reserve_launch(&self, slug: &str) -> LaunchReservation<'_> {
        let mut active = self.launch_reservations.lock();
        while active.contains(slug) {
            self.launch_ready.wait(&mut active);
        }
        active.insert(slug.to_string());
        LaunchReservation {
            registry: self,
            slug: slug.to_string(),
        }
    }
}
