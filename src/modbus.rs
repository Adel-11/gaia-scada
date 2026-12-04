use super::{change_point, now, valid_name, Point, Shared};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    io::{self, Read, Write},
    net::{IpAddr, SocketAddr, TcpStream},
    sync::Arc,
    time::Duration,
};

const MAX_DEVICES: usize = 8;
const MAX_TAGS_PER_DEVICE: usize = 48;
const CONFIG_LIMIT: u64 = 128 * 1024;

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Device {
    id: String,
    name: String,
    address: SocketAddr,
    unit: u8,
    interval_ms: Option<u64>,
    timeout_ms: Option<u64>,
    tags: Vec<Tag>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Tag {
    name: String,
    address: u16,
    source: Source,
    kind: Kind,
    #[serde(default)]
    byte_swap: bool,
    #[serde(default)]
    word_swap: bool,
    scale: Option<f64>,
    offset: Option<f64>,
    bit: Option<u8>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Source { Coil, Discrete, Holding, Input }

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Kind { Bool, U16, I16, U32, I32, F32, F64 }

#[derive(Clone, Serialize)]
pub(super) struct Status {
    id: String,
    name: String,
    protocol: &'static str,
    status: &'static str,
    points: usize,
    updated_at: Option<u64>,
    failed_points: usize,
}

impl Source {
    fn function(self) -> u8 {
        match self { Self::Coil=>1, Self::Discrete=>2, Self::Holding=>3, Self::Input=>4 }
    }

    fn bit(self) -> bool { matches!(self, Self::Coil | Self::Discrete) }
}

impl Kind {
    fn width(self) -> u16 {
        match self { Self::Bool | Self::U16 | Self::I16=>1, Self::U32 | Self::I32 | Self::F32=>2, Self::F64=>4 }
    }
}

fn invalid(message: &'static str) -> io::Error { io::Error::new(io::ErrorKind::InvalidData, message) }

fn local_target(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(ip) => {
            let bytes = ip.octets();
            ip.is_private() || ip.is_loopback() || (bytes[0] == 100 && (64..=127).contains(&bytes[1]))
        }
        IpAddr::V6(ip) => ip.is_loopback() || (ip.octets()[0] & 0xfe == 0xfc)
            || ip.to_ipv4_mapped().is_some_and(|mapped| local_target(IpAddr::V4(mapped))),
    }
}

pub(super) fn configure(points: &mut BTreeMap<String, Point>, protected: bool) -> io::Result<Vec<Device>> {
    let Some(path) = env::var_os("SCADA_MODBUS_CONFIG") else {
        points.retain(|_, point| point.source != Some(PointSource::Modbus));
        return Ok(Vec::new());
    };
    if !protected { return Err(invalid("Modbus requires a protected instance with a configured administrator")); }
    if fs::metadata(&path)?.len() > CONFIG_LIMIT { return Err(invalid("Modbus configuration is too large")); }
    let devices: Vec<Device> = serde_json::from_slice(&fs::read(path)?)?;
    if devices.len() > MAX_DEVICES { return Err(invalid("Too many Modbus devices")); }
    let mut device_ids = BTreeSet::new();
    let mut tag_names = BTreeSet::new();
    for device in &devices {
        let timeout = device.timeout_ms.unwrap_or(600);
        let interval = device.interval_ms.unwrap_or(2000);
        if !valid_name(&device.id) || !valid_name(&device.name) || device.id == "SIM-01"
            || !device_ids.insert(&device.id) || !local_target(device.address.ip()) || device.address.port() == 0
            || device.unit == 0 || device.tags.is_empty() || device.tags.len() > MAX_TAGS_PER_DEVICE
            || !(100..=5000).contains(&timeout) || !(500..=60000).contains(&interval) {
            return Err(invalid("Invalid Modbus device configuration"));
        }
        for tag in &device.tags {
            if !valid_name(&tag.name) || !tag_names.insert(&tag.name)
                || points.get(&tag.name).is_some_and(|point| point.source != Some(PointSource::Modbus))
                || tag.address.checked_add(tag.kind.width()-1).is_none()
                || (tag.source.bit() && (!matches!(tag.kind, Kind::Bool) || tag.bit.is_some()))
                || (!tag.source.bit() && matches!(tag.kind, Kind::Bool) && !tag.bit.is_some_and(|bit| bit < 16))
                || (!matches!(tag.kind, Kind::Bool) && tag.bit.is_some())
                || tag.scale.is_some_and(|x| !x.is_finite())
                || tag.offset.is_some_and(|x| !x.is_finite()) {
                return Err(invalid("Invalid or duplicate Modbus variable"));
            }
        }
    }
    points.retain(|name, point| point.source != Some(PointSource::Modbus) || tag_names.contains(name));
    for device in &devices {
        for tag in &device.tags {
            let point = points.entry(tag.name.clone()).or_insert(Point {
                value: Value::Null, revision: 0, quality: "bad".into(), writable: false,
                source: Some(PointSource::Modbus),
            });
            point.quality = if point.value.is_null() { "bad" } else { "stale" }.into();
        }
    }
    Ok(devices)
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub(super) enum PointSource { Modbus }

fn read_tag(stream: &mut TcpStream, unit: u8, tx: u16, tag: &Tag) -> io::Result<Value> {
    let [tx_hi, tx_lo] = tx.to_be_bytes();
    let [addr_hi, addr_lo] = tag.address.to_be_bytes();
    let [count_hi, count_lo] = tag.kind.width().to_be_bytes();
    let function = tag.source.function();
    stream.write_all(&[tx_hi, tx_lo, 0, 0, 0, 6, unit, function, addr_hi, addr_lo, count_hi, count_lo])?;
    let mut header = [0; 7];
    stream.read_exact(&mut header)?;
    let length = u16::from_be_bytes([header[4], header[5]]);
    if header[0..4] != [tx_hi, tx_lo, 0, 0] || header[6] != unit || !(3..=11).contains(&length) {
        return Err(invalid("Invalid Modbus response header"));
    }
    let mut buffer = [0; 10];
    let body = &mut buffer[..usize::from(length - 1)];
    stream.read_exact(body)?;
    if body[0] == (function | 0x80) {
        return Err(io::Error::other(format!("Modbus exception {}", body[1])));
    }
    let expected = if tag.source.bit() { 1 } else { usize::from(tag.kind.width()) * 2 };
    if body.len() != expected + 2 || body[0] != function || usize::from(body[1]) != expected {
        return Err(invalid("Unexpected Modbus response length or function"));
    }
    decode(tag, &body[2..])
}

fn decode(tag: &Tag, bytes: &[u8]) -> io::Result<Value> {
    if tag.source.bit() {
        return bytes.first().map(|byte| json!(byte & 1 != 0)).ok_or_else(|| invalid("Empty Modbus bit"));
    }
    if bytes.len() != usize::from(tag.kind.width()) * 2 { return Err(invalid("Wrong register count")); }
    let mut raw = [0; 8];
    for (index, pair) in bytes.chunks_exact(2).enumerate() {
        let word = if tag.word_swap { usize::from(tag.kind.width()) - 1 - index } else { index };
        raw[word * 2] = pair[tag.byte_swap as usize];
        raw[word * 2 + 1] = pair[(!tag.byte_swap) as usize];
    }
    let first = [raw[0], raw[1]];
    let four = [raw[0], raw[1], raw[2], raw[3]];
    let value = match tag.kind {
        Kind::Bool => {
            let bit = tag.bit.ok_or_else(|| invalid("Missing Modbus bit index"))?;
            return Ok(json!((u16::from_be_bytes(first) >> bit) & 1 != 0));
        }
        Kind::U16 => f64::from(u16::from_be_bytes(first)),
        Kind::I16 => f64::from(i16::from_be_bytes(first)),
        Kind::U32 => f64::from(u32::from_be_bytes(four)),
        Kind::I32 => f64::from(i32::from_be_bytes(four)),
        Kind::F32 => f64::from(f32::from_be_bytes(four)),
        Kind::F64 => f64::from_be_bytes(raw),
    } * tag.scale.unwrap_or(1.0) + tag.offset.unwrap_or(0.0);
    if !value.is_finite() { return Err(invalid("Decoded value is not finite")); }
    Ok(json!(value))
}

fn poll(device: &Device) -> (Vec<Option<Value>>, Option<String>) {
    let mut readings = Vec::new();
    let result: io::Result<()> = (|| {
        let timeout = Duration::from_millis(device.timeout_ms.unwrap_or(600));
        let mut stream = TcpStream::connect_timeout(&device.address, timeout)?;
        stream.set_read_timeout(Some(timeout))?;
        stream.set_write_timeout(Some(timeout))?;
        for (index, tag) in device.tags.iter().enumerate() {
            readings.push(Some(read_tag(&mut stream, device.unit, index as u16 + 1, tag)?));
        }
        Ok(())
    })();
    readings.resize(device.tags.len(), None);
    (readings, result.err().map(|error| error.to_string()))
}

pub(super) fn start(app: &Shared, devices: Vec<Device>) {
    for device in devices {
        let app = app.clone();
        let device = Arc::new(device);
        let status = Status {
            id: device.id.clone(), name: device.name.clone(), protocol:"Modbus TCP",
            status:"waiting", points:device.tags.len(), updated_at:None, failed_points:0,
        };
        app.devices.lock().unwrap_or_else(|error| error.into_inner()).insert(device.id.clone(), status);
        tokio::spawn(async move {
            let interval = Duration::from_millis(device.interval_ms.unwrap_or(2000));
            let mut previous_error = None;
            loop {
                let poll_device = device.clone();
                let result = tokio::task::spawn_blocking(move || poll(&poll_device)).await;
                let (readings, error) = result.unwrap_or_else(|err| (vec![None; device.tags.len()], Some(err.to_string())));
                let failures = readings.iter().filter(|sample| sample.is_none()).count();
                {
                    let mut state = app.current.lock().await;
                    let mut changed = false;
                    for (tag, reading) in device.tags.iter().zip(readings) {
                        let Some(point) = state.points.get_mut(&tag.name) else { continue };
                        let quality = if reading.is_some() { "good" } else if point.value.is_null() { "bad" } else { "stale" };
                        if point.quality != quality {
                            point.quality = quality.into();
                            point.revision += 1;
                            changed = true;
                        }
                        if let Some(reading) = reading {
                            changed |= point.value != reading;
                            change_point(point, reading);
                        }
                    }
                    if changed { state.revision += 1; }
                }
                if let Some(status) = app.devices.lock().unwrap_or_else(|err| err.into_inner()).get_mut(&device.id) {
                    status.failed_points = failures;
                    status.status = if failures == 0 { "online" } else if failures == status.points { "offline" } else { "degraded" };
                    if failures < status.points { status.updated_at = Some(now()); }
                }
                if error != previous_error {
                    eprintln!("{}", json!({"event":"modbus_status","device":device.id,"error":error}));
                    previous_error = error;
                }
                tokio::time::sleep(interval).await;
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{net::TcpListener, thread};

    fn example() -> Tag {
        Tag { name:"AI101".into(), address:17, source:Source::Holding, kind:Kind::F32,
            byte_swap:false, word_swap:true, scale:Some(2.0), offset:Some(1.0), bit: None }
    }

    #[test]
    fn scales_two_register_float_with_swapped_words() {
        assert_eq!(decode(&example(), &[0, 0, 0x41, 0x48]).unwrap(), json!(26.0));
    }

    #[test]
    fn validates_wire_exchange_with_loopback_device() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut request = [0; 12];
            socket.read_exact(&mut request).unwrap();
            assert_eq!(request, [0, 42, 0, 0, 0, 6, 1, 3, 0, 17, 0, 2]);
            socket.write_all(&[0, 42, 0, 0, 0, 7, 1, 3, 4, 0, 0, 0x41, 0x48]).unwrap();
        });
        let mut socket = TcpStream::connect(addr).unwrap();
        assert_eq!(read_tag(&mut socket, 1, 42, &example()).unwrap(), json!(26.0));
        server.join().unwrap();
    }
}
