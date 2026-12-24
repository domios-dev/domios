use crate::multiplexer::state::MultiplexerState;
pub use crate::service::session_persist::persistence_test_support::assert_unavailable_rejects_persistence_without_a_commit;
use crate::service::test_fixture::ServiceFixture;
use crate::session::store::StorageDeskAdapter;
use crate::startup::StorageAuthority;
use crate::storage::Storage;
use std::path::Path;
use std::time::Duration;

const DEADLINE: Duration = Duration::from_secs(30);

pub struct ServiceInstance {
    pub fixture: ServiceFixture,
    pub storage: Storage,
    authority: StorageAuthority,
}

impl ServiceInstance {
    pub fn open_with_mux(root: &Path, mux: MultiplexerState) -> Self {
        if !root.join("storage").exists() {
            crate::storage::test_support::seed_empty_root(root);
        }
        let authority = crate::startup::open_instance_storage_at(root);
        let storage = authority
            .require_ready()
            .expect("startup opens ready Storage")
            .clone();
        let fixture = ServiceFixture::new_at(mux, root);
        assert!(fixture.service.set_ext(authority.clone()).is_ok());
        let svc = &fixture.service;
        crate::service::session_persist::install_storage_desk_adapter(
            svc,
            StorageDeskAdapter::from_storage(storage.clone()),
        )
        .expect("startup installs the Storage desk adapter");
        crate::service::session_persist::start_worker(svc)
            .expect("startup starts the desk persistence worker");
        let is_empty = StorageDeskAdapter::from_storage(storage.clone())
            .snapshot()
            .expect("read startup desk")
            .workspaces
            .is_empty();
        if is_empty {
            crate::service::session_persist::write_session_snapshot_with_intent(
                svc,
                &fixture.service.mux,
                crate::session::store::SaveIntent::AuthorizedReduction,
            )
            .expect("startup boot resync commits the initialized desk");
        }
        Self {
            fixture,
            storage,
            authority,
        }
    }

    fn open(root: &Path) -> Self {
        let authority = crate::startup::open_instance_storage_at(root);
        let storage = authority
            .require_ready()
            .expect("startup opens ready Storage")
            .clone();
        let snapshot = StorageDeskAdapter::from_storage(storage.clone())
            .snapshot()
            .expect("startup restores the Storage desk");
        let mux = if snapshot.workspaces.is_empty() {
            MultiplexerState::new().0
        } else {
            MultiplexerState::from_session_snapshot(&snapshot)
        };
        let fixture = ServiceFixture::new_at(mux, root);
        assert!(fixture.service.set_ext(authority.clone()).is_ok());
        let svc = &fixture.service;
        crate::service::session_persist::install_storage_desk_adapter(
            svc,
            StorageDeskAdapter::from_storage(storage.clone()),
        )
        .expect("startup installs the Storage desk adapter");
        crate::service::session_persist::start_worker(svc)
            .expect("startup starts the desk persistence worker");
        let is_empty = snapshot.workspaces.is_empty();
        if is_empty {
            crate::service::session_persist::write_session_snapshot_with_intent(
                svc,
                &fixture.service.mux,
                crate::session::store::SaveIntent::AuthorizedReduction,
            )
            .expect("startup boot resync commits its initialized desk");
        }
        Self {
            fixture,
            storage,
            authority,
        }
    }

    pub fn restart(self, root: &Path) -> Self {
        let svc = &self.fixture.service;
        if let Some(curator) =
            svc.try_ext::<crate::service::curator_runtime::CuratorEventShutdown>()
        {
            assert!(
                curator.stop(DEADLINE),
                "the old Curator event loop stops before restart"
            );
        }
        svc.kpi.drain();
        crate::service::session_persist::stop_worker(svc)
            .expect("the old daemon drains desk persistence before shutdown");
        drop(self.fixture);
        drop(self.authority);
        self.storage
            .shutdown()
            .wait(DEADLINE)
            .expect("the old Storage owner closes before restart");
        Self::open(root)
    }
}

pub fn started(root: &Path) -> ServiceInstance {
    ServiceInstance::open_with_mux(root, MultiplexerState::new().0)
}

pub fn close(instance: ServiceInstance) {
    let svc = &instance.fixture.service;
    if let Some(curator) = svc.try_ext::<crate::service::curator_runtime::CuratorEventShutdown>() {
        assert!(curator.stop(DEADLINE), "Curator event loop stops cleanly");
    }
    svc.kpi.drain();
    crate::service::session_persist::stop_worker(svc)
        .expect("desk persistence worker stops cleanly");
    drop(instance.fixture);
    drop(instance.authority);
    instance
        .storage
        .shutdown()
        .wait(DEADLINE)
        .expect("Storage shuts down cleanly");
}
