import {assert, isNode} from '../test-util-core.mjs'
import {getFile} from '../test-util-core.mjs'
import {Exifr} from '../../src/bundles/full.mjs'
import {promises as fs} from 'fs'
import path from 'path'


describe('JPEG - JpegFileParser', () => {

	describe('.findAppSegments()', () => {

		it(`finds APP segments existing in jpg file`, async () => {
			let input = await getFile('IMG_20180725_163423.jpg')
			let exr = new Exifr({tiff: true, xmp: true, jfif: true})
			await exr.read(input)
			exr.setup()
			let jpegFileParser = exr.fileParser
			jpegFileParser.findAppSegments()
			let jfifSegment = jpegFileParser.appSegments.find(segment => segment.type === 'jfif')
			assert.isDefined(jfifSegment)
			assert.equal(jfifSegment.offset, 25388)
			assert.equal(jfifSegment.length, 18)
			assert.equal(jfifSegment.start, 25397)
			assert.equal(jfifSegment.size, 9)
			assert.equal(jfifSegment.end, 25406)
			let tiffSegment = jpegFileParser.appSegments.find(segment => segment.type === 'tiff')
			assert.isDefined(tiffSegment)
		})

		it(`doesn't find segment not present in jpg file`, async () => {
			let input = await getFile('IMG_20180725_163423.jpg')
			let exr = new Exifr({tiff: true, xmp: true, jfif: true})
			await exr.read(input)
			exr.setup()
			let jpegFileParser = exr.fileParser
			jpegFileParser.findAppSegments()
			let xmpSegment = jpegFileParser.appSegments.find(segment => segment.type === 'xmp')
			assert.isUndefined(xmpSegment)
		})

		it(`multisegment ICC - finds all segments`, async () => {
			let input = await getFile('issue-metadata-extractor-65.jpg')
			let exr = new Exifr(true)
			await exr.read(input)
			exr.setup()
			let jpegFileParser = exr.fileParser
			jpegFileParser.findAppSegments()
			let iccSegments = jpegFileParser.appSegments.filter(segment => segment.type === 'icc')
			assert.lengthOf(iccSegments, 9)
		})

	})

	// Regression tests for #141: an APP segment starting close to the end of a
	// chunk used to be identified by reading past the available bytes, throwing
	// a RangeError and losing all metadata. Synthetic JPEGs are built with an
	// EXIF segment, a COM padding segment pushing the next segment to a chosen
	// offset, and an XMP segment, then parsed chunked (via a temp file, so the
	// FsReader reads 64 KiB chunks) and whole-file.
	isNode && describe('APP segment straddling chunk boundary (#141)', () => {

		const XMP_XML = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:xap="http://ns.adobe.com/xap/1.0/" xap:Rating="5"/></rdf:RDF></x:xmpmeta>'
		const options = {xmp: true, mergeOutput: false, jfif: false, icc: false, iptc: true}
		let tempDir, tempFile

		before(async () => {
			tempDir = await fs.mkdtemp(path.join(process.cwd(), 'exifr-test-'))
			tempFile = path.join(tempDir, 'synthetic.jpg')
		})

		after(async () => {
			await fs.unlink(tempFile).catch(() => {})
			await fs.rmdir(tempDir).catch(() => {})
		})

		function segment(marker2, payload) {
			let length = payload.length + 2
			return Buffer.concat([Buffer.from([0xff, marker2, length >> 8, length & 0xff]), payload])
		}

		function exifSegment() {
			// Minimal TIFF with a single IFD0 Make tag.
			let tiff = Buffer.alloc(34)
			tiff.write('II', 0)
			tiff.writeUInt16LE(42, 2)
			tiff.writeUInt32LE(8, 4) // IFD0 offset
			tiff.writeUInt16LE(1, 8) // IFD0 entry count
			tiff.writeUInt16LE(271, 10) // Make
			tiff.writeUInt16LE(2, 12) // ASCII
			tiff.writeUInt32LE(8, 14) // value length
			tiff.writeUInt32LE(26, 18) // value offset
			tiff.writeUInt32LE(0, 22) // next IFD
			tiff.write('TestCam\0', 26)
			return segment(0xe1, Buffer.concat([Buffer.from('Exif\0\0'), tiff]))
		}

		function xmpSegment() {
			return segment(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0' + XMP_XML))
		}

		// JPEG with EXIF, then COM padding so tailSegments start at targetOffset.
		function buildJpeg(targetOffset, tailSegments) {
			let soi = Buffer.from([0xff, 0xd8])
			let exif = exifSegment()
			let padLength = targetOffset - soi.length - exif.length
			let com = segment(0xfe, Buffer.alloc(padLength - 4, 0x20))
			return Buffer.concat([soi, exif, com, ...tailSegments, Buffer.from([0xff, 0xd9])])
		}

		async function parseWhole(buffer) {
			let exr = new Exifr(options)
			await exr.read(buffer)
			return exr.parse()
		}

		async function parseChunked(buffer) {
			await fs.writeFile(tempFile, buffer)
			let exr = new Exifr({...options, chunked: true, firstChunkSize: 65536, chunkSize: 65536})
			await exr.read(tempFile)
			let output = await exr.parse()
			await exr.file.close()
			return output
		}

		function assertMetadata(output) {
			assert.isUndefined(output.errors, 'output should not contain errors')
			assert.equal(output.ifd0.Make, 'TestCam')
			assert.equal(output.xap.Rating, 5)
		}

		it(`chunked parsing matches whole-file parsing for XMP starting around the 64 KiB boundary`, async function() {
			this.timeout(10000)
			for (let offset = 65480; offset <= 65560; offset++) {
				let buffer = buildJpeg(offset, [xmpSegment()])
				assertMetadata(await parseWhole(buffer))
				assertMetadata(await parseChunked(buffer))
			}
		})

		it(`non-XMP APP1 segment straddling the boundary is skipped and XMP after it is found`, async () => {
			// Payload starts with 'http' so XMP identification reads the full
			// 20-byte core header before rejecting the segment.
			let unknownApp1 = segment(0xe1, Buffer.from('http://example.com/not-xmp'))
			let buffer = buildJpeg(65520, [unknownApp1, xmpSegment()])
			assertMetadata(await parseWhole(buffer))
			assertMetadata(await parseChunked(buffer))
		})

		it(`APP13 Photoshop segment without IPTC straddling the boundary is skipped and XMP after it is found`, async () => {
			let app13 = segment(0xed, Buffer.concat([Buffer.from('Photoshop 3.0\0'), Buffer.alloc(200)]))
			let buffer = buildJpeg(65520, [app13, xmpSegment()])
			assertMetadata(await parseWhole(buffer))
			assertMetadata(await parseChunked(buffer))
		})

		it(`extended XMP segment straddling the boundary is parsed chunked`, async () => {
			let header = Buffer.from('http://ns.adobe.com/xmp/extension/\0')
			let guid = Buffer.alloc(32, 0x41)
			// Pad so the XML starts at offset + 79, where the parser expects it.
			let rest = Buffer.alloc(79 - 4 - header.length - guid.length)
			rest[72 - 4 - header.length - guid.length] = 1 // chunk count byte
			let extended = segment(0xe1, Buffer.concat([header, guid, rest, Buffer.from(XMP_XML)]))
			let buffer = buildJpeg(65480, [extended])
			assertMetadata(await parseWhole(buffer))
			assertMetadata(await parseChunked(buffer))
		})

		it(`truncated XMP header at EOF terminates and keeps EXIF`, async () => {
			let buffer = Buffer.concat([
				Buffer.from([0xff, 0xd8]),
				exifSegment(),
				xmpSegment().subarray(0, 20),
			])
			for (let output of [await parseWhole(buffer), await parseChunked(buffer)]) {
				assert.isUndefined(output.errors, 'output should not contain errors')
				assert.equal(output.ifd0.Make, 'TestCam')
			}
		})

		it(`truncated segment marker at EOF terminates and keeps EXIF`, async () => {
			let buffer = Buffer.concat([
				Buffer.from([0xff, 0xd8]),
				exifSegment(),
				Buffer.from([0xff, 0xe1, 0x01]),
			])
			for (let output of [await parseWhole(buffer), await parseChunked(buffer)]) {
				assert.isUndefined(output.errors, 'output should not contain errors')
				assert.equal(output.ifd0.Make, 'TestCam')
			}
		})

	})

})