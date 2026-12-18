/*
 * bookpack — пакует PDF в постраничные AVIF + WebP для читалки библиотеки.
 *
 * Зачем: страницы готовой книги лежат отдельными файлами и отдаются статикой
 * (GitHub Pages + Firebase Hosting). Читалка тогда не качает 70 МБ PDF и не
 * зависит от Google Drive: страница открывается сразу.
 *
 * AVIF в 2-2.5 раза легче исходного JPEG (и заметно легче WebP), WebP — запасной
 * вариант для старых браузеров.
 *
 * Сборка и запуск:
 *   g++ -O2 -std=c++17 -o bookpack pack.cpp $(pkg-config --cflags --libs libwebp libavif)
 *   ./bookpack book.pdf pages/<driveId> 1100 55 50
 *     ширина страницы px | качество WebP | качество AVIF
 *
 * Что делает:
 *   1) рендерит PDF через poppler (pdftoppm -r 144 -scale-to-x W -scale-to-y -1)
 *      в PPM;
 *   2) каждый PPM сжимает в WebP (libwebp) и AVIF (libavif);
 *   3) пишет index.json: { v, pages, w, h, dpi, ext:"avif", fallback:"webp" }.
 */
#include <webp/encode.h>
#include <avif/avif.h>

#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <iterator>
#include <string>
#include <unistd.h>
#include <vector>

namespace fs = std::filesystem;

static std::string shQuote(const std::string& s) {
    std::string out = "'";
    for (char c : s) {
        if (c == '\'') out += "'\\''";
        else out += c;
    }
    out += "'";
    return out;
}

struct Ppm {
    int w = 0, h = 0, maxv = 0;
    std::vector<uint8_t> rgb;
};

static bool readPpm(const fs::path& file, Ppm& out) {
    std::ifstream f(file, std::ios::binary);
    if (!f) return false;

    auto token = [&]() -> std::string {
        std::string t;
        char c;
        while (f.get(c)) {
            if (c == '#') {
                std::string line;
                std::getline(f, line);
                continue;
            }
            if (c == ' ' || c == '\n' || c == '\r' || c == '\t') continue;
            t += c;
            while (f.get(c)) {
                if (c == ' ' || c == '\n' || c == '\r' || c == '\t') break;
                t += c;
            }
            return t;
        }
        return t;
    };

    if (token() != "P6") return false;
    out.w = std::stoi(token());
    out.h = std::stoi(token());
    out.maxv = std::stoi(token());
    if (out.w <= 0 || out.h <= 0 || out.maxv != 255) return false;

    out.rgb.resize(static_cast<size_t>(out.w) * out.h * 3);
    f.read(reinterpret_cast<char*>(out.rgb.data()), static_cast<std::streamsize>(out.rgb.size()));
    return static_cast<size_t>(f.gcount()) == out.rgb.size();
}

static bool encodeWebp(const Ppm& img, const fs::path& dst, float quality) {
    uint8_t* encoded = nullptr;
    size_t size = WebPEncodeRGB(img.rgb.data(), img.w, img.h, img.w * 3, quality, &encoded);
    if (!size || !encoded) return false;

    std::ofstream f(dst, std::ios::binary);
    f.write(reinterpret_cast<const char*>(encoded), static_cast<std::streamsize>(size));
    WebPFree(encoded);
    return static_cast<bool>(f);
}

static bool encodeAvif(const Ppm& img, const fs::path& dst, int quality) {
    avifImage* image = avifImageCreate(img.w, img.h, 8, AVIF_PIXEL_FORMAT_YUV420);
    if (!image) return false;

    avifRGBImage rgb;
    avifRGBImageSetDefaults(&rgb, image);
    rgb.width = static_cast<uint32_t>(img.w);
    rgb.height = static_cast<uint32_t>(img.h);
    rgb.depth = 8;
    rgb.format = AVIF_RGB_FORMAT_RGB;
    rgb.pixels = const_cast<uint8_t*>(img.rgb.data());
    rgb.rowBytes = static_cast<uint32_t>(img.w * 3);

    bool ok = false;
    if (avifImageRGBToYUV(image, &rgb) == AVIF_RESULT_OK) {
        avifEncoder* enc = avifEncoderCreate();
        if (enc) {
            enc->speed = 8;
            enc->quality = quality;
            enc->timescale = 1;
            avifRWData out = AVIF_DATA_EMPTY;
            if (avifEncoderAddImage(enc, image, 1, AVIF_ADD_IMAGE_FLAG_SINGLE) == AVIF_RESULT_OK &&
                avifEncoderFinish(enc, &out) == AVIF_RESULT_OK && out.data && out.size) {
                std::ofstream f(dst, std::ios::binary);
                f.write(reinterpret_cast<const char*>(out.data), static_cast<std::streamsize>(out.size));
                ok = static_cast<bool>(f);
            }
            avifRWDataFree(&out);
            avifEncoderDestroy(enc);
        }
    }
    avifImageDestroy(image);
    return ok;
}

int main(int argc, char** argv) {
    if (argc < 3) {
        std::cerr << "usage: bookpack <book.pdf> <output-dir> [width=1100] [webpQuality=55] [avifQuality=50]\n";
        return 2;
    }
    const std::string pdf = argv[1];
    const fs::path outDir = argv[2];
    const int width = argc > 3 ? std::stoi(argv[3]) : 1100;
    const float webpQ = argc > 4 ? std::stof(argv[4]) : 55.0f;
    const int avifQ = argc > 5 ? std::stoi(argv[5]) : 50;

    const fs::path tmp = fs::temp_directory_path() / ("bookpack-" + std::to_string(::getpid()));
    fs::create_directories(tmp);
    fs::create_directories(outDir);

    const std::string cmd = "pdftoppm -r 144 -q -scale-to-x " + std::to_string(width) +
                            " -scale-to-y -1 " + shQuote(pdf) + " " + shQuote((tmp / "p").string());
    if (std::system(cmd.c_str()) != 0) {
        std::cerr << "bookpack: pdftoppm failed (poppler-utils installed?)\n";
        fs::remove_all(tmp);
        return 1;
    }

    std::vector<fs::path> pages;
    for (const auto& entry : fs::directory_iterator(tmp)) {
        if (entry.is_regular_file() && entry.path().extension() == ".ppm") pages.push_back(entry.path());
    }
    std::sort(pages.begin(), pages.end());

    int index = 0;
    int w = 0, h = 0;
    size_t totalAvif = 0, totalWebp = 0;
    for (const auto& page : pages) {
        Ppm img;
        if (!readPpm(page, img)) {
            std::cerr << "bookpack: bad ppm " << page << "\n";
            fs::remove_all(tmp);
            return 1;
        }
        if (!w) { w = img.w; h = img.h; }
        char name[32];
        std::snprintf(name, sizeof(name), "%03d", ++index);
        const fs::path dstA = outDir / (std::string(name) + ".avif");
        if (!encodeAvif(img, dstA, avifQ)) {
            std::cerr << "bookpack: encode failed for " << page << "\n";
            fs::remove_all(tmp);
            return 1;
        }
        totalAvif += fs::file_size(dstA);
        if (webpQ > 0) {
            const fs::path dstW = outDir / (std::string(name) + ".webp");
            if (!encodeWebp(img, dstW, webpQ)) {
                std::cerr << "bookpack: webp encode failed for " << page << "\n";
                fs::remove_all(tmp);
                return 1;
            }
            totalWebp += fs::file_size(dstW);
        }
        fs::remove(page);
    }

    /* Текстовый слой страниц (для кнопки «копировать текст»): pdftotext -layout
     * в один файл с разделителем \f, затем по файлу txt/NNN.txt на страницу.
     * У сканов без OCR текст пустой — у читалки тогда честное сообщение. */
    {
        const fs::path allTxt = tmp / "all.txt";
        const std::string tcmd = "pdftotext -layout " + shQuote(pdf) + " " + shQuote(allTxt.string()) + " 2>/dev/null";
        std::string all;
        if (std::system(tcmd.c_str()) == 0 && fs::exists(allTxt)) {
            std::ifstream tf(allTxt, std::ios::binary);
            all.assign(std::istreambuf_iterator<char>(tf), std::istreambuf_iterator<char>());
        }
        const fs::path txtDir = outDir / "txt";
        fs::create_directories(txtDir);
        size_t start = 0;
        for (int pno = 1; pno <= index; pno++) {
            std::string page;
            if (all.empty()) {
                page = "";
            } else {
                size_t pos = all.find('\f', start);
                page = all.substr(start, pos == std::string::npos ? std::string::npos : pos - start);
                if (pos != std::string::npos) start = pos + 1;
                else start = all.size();
            }
            size_t a = page.find_first_not_of(" \t\r\n");
            size_t b = page.find_last_not_of(" \t\r\n");
            page = (a == std::string::npos) ? std::string() : page.substr(a, b - a + 1);
            char tn[32];
            std::snprintf(tn, sizeof(tn), "txt/%03d.txt", pno);
            std::ofstream tf(outDir / tn, std::ios::binary);
            tf << page << "\n";
        }
    }

    fs::remove_all(tmp);

    std::ofstream manifest(outDir / "index.json");
    manifest << "{\"v\":2,\"rev\":2,\"pages\":" << index << ",\"w\":" << w << ",\"h\":" << h
             << ",\"dpi\":144,\"ext\":\"avif\"";
    if (webpQ > 0) manifest << ",\"fallback\":\"webp\"";
    manifest << "}";
    manifest.close();

    std::cout << "bookpack: " << index << " pages, AVIF " << (totalAvif / 1024 / 1024)
              << " MB (avg " << (index ? totalAvif / index / 1024 : 0) << " KB), WebP "
              << (totalWebp / 1024 / 1024) << " MB (avg " << (index ? totalWebp / index / 1024 : 0)
              << " KB), " << w << "x" << h << " -> " << outDir << "\n";
    return index > 0 ? 0 : 1;
}
