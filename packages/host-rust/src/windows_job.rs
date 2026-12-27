use std::{
    io,
    os::windows::{
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::{ChildExt, CommandExt},
    },
    process::{Child, Command, ExitStatus},
    ptr,
};
use winapi::um::{
    jobapi2::{
        AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject, TerminateJobObject,
    },
    processthreadsapi::ResumeThread,
    winbase::{CREATE_NO_WINDOW, CREATE_SUSPENDED},
    winnt::{
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JobObjectExtendedLimitInformation,
    },
};

pub struct Job {
    child: Child,
    handle: OwnedHandle,
}

pub fn spawn_group(cmd: &mut Command) -> io::Result<Job> {
    // SAFETY: unnamed non-inheritable job, owned exactly once after checking for NULL.
    let raw = unsafe { CreateJobObjectW(ptr::null_mut(), ptr::null()) };
    if raw.is_null() {
        return Err(io::Error::last_os_error());
    }
    let handle = unsafe { OwnedHandle::from_raw_handle(raw.cast()) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: limits stays live for the call and matches the information class.
    if unsafe {
        SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            ptr::from_mut(&mut limits).cast(),
            size_of_val(&limits) as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let mut child = cmd
        .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)
        .spawn()?;
    // SAFETY: both handles belong to the suspended child. Never resume before containment.
    let started = unsafe {
        AssignProcessToJobObject(raw, child.as_raw_handle().cast()) != 0
            && ResumeThread(child.main_thread_handle().as_raw_handle().cast()) != u32::MAX
    };
    if !started {
        let error = io::Error::last_os_error();
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    Ok(Job { child, handle })
}

impl Job {
    pub fn inner(&mut self) -> &mut Child {
        &mut self.child
    }
    pub fn id(&self) -> u32 {
        self.child.id()
    }
    pub fn wait(&mut self) -> io::Result<ExitStatus> {
        self.child.wait()
    }
    pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.child.try_wait()
    }
    pub fn kill(&mut self) -> io::Result<()> {
        // SAFETY: the job handle is owned by self for the duration of the call.
        if unsafe { TerminateJobObject(self.handle.as_raw_handle().cast(), 1) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}
